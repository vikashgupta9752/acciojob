import crypto from 'crypto';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import { disconnectPrisma, prisma } from '../src/database/prisma.js';
import { closeRedisConnections, REDIS_KEYS, redis } from '../src/database/redis.js';
import { closeQueues, dispatchQueue, offerExpiryQueue, orderEventsQueue } from '../src/queues/index.js';
import { createDispatchWorker, createOfferExpiryWorker } from '../src/workers/dispatch.worker.js';

const NUM_RIDERS = Number(process.env.SIM_RIDERS ?? 100);
const NUM_ORDERS = Number(process.env.SIM_ORDERS ?? 240);
const NUM_RESTAURANTS = Number(process.env.SIM_RESTAURANTS ?? 10);
const NUM_CUSTOMERS = Number(process.env.SIM_CUSTOMERS ?? 50);
const RIDER_CAPACITY = Number(process.env.SIM_RIDER_CAPACITY ?? 3);
const PING_INTERVAL_MS = Number(process.env.SIM_PING_INTERVAL_MS ?? 5000);
const REJECT_PROBABILITY = Number(process.env.SIM_REJECT_PROBABILITY ?? 0.15);

function signWebhook(rawBody: string): string {
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto
    .createHmac('sha256', env.PAYMENT_WEBHOOK_SECRET)
    .update(`${t}.${rawBody}`)
    .digest('hex');
  return `t=${t},v1=${v1}`;
}

async function runSimulation() {
  env.ENABLE_EVAL_ENDPOINTS = true;
  const app = createApp();

  await prisma.$connect();

  // Clean slate for clean metrics
  await prisma.$executeRawUnsafe(`
    TRUNCATE TABLE
      "DelayClassification", "Notification", "OrderStatusHistory", "WebhookEvent",
      "Payment", "RiderAssignment", "DispatchOffer", "RiderLocation",
      "OrderItem", "Order", "MenuItem", "Rider", "Restaurant", "Customer", "User"
    RESTART IDENTITY CASCADE;
  `);
  await redis.del(REDIS_KEYS.RIDER_LOCATIONS_GEO, REDIS_KEYS.RIDER_LAST_SEEN_ZSET);
  await dispatchQueue.obliterate({ force: true }).catch(() => {});
  await offerExpiryQueue.obliterate({ force: true }).catch(() => {});
  await orderEventsQueue.obliterate({ force: true }).catch(() => {});

  const dispatchWorker = createDispatchWorker(10);
  const expiryWorker = createOfferExpiryWorker(5);

  console.log(
    `Starting Tomato Live load simulation: ${NUM_RIDERS} riders (cap=${RIDER_CAPACITY}), ${NUM_ORDERS} orders...`
  );

  // 1. Generate test actors via /api/eval/actors
  const evalRes = await request(app)
    .post('/api/eval/actors')
    .send({
      riders: NUM_RIDERS,
      restaurants: NUM_RESTAURANTS,
      customers: NUM_CUSTOMERS,
      near: { lat: 30.9, lng: 75.85 },
      rider_capacity: RIDER_CAPACITY,
    });

  if (evalRes.status !== 201) {
    throw new Error(`Failed to create eval actors: ${JSON.stringify(evalRes.body)}`);
  }

  const riders = evalRes.body.riders as Array<{
    id: string;
    token: string;
    capacity: number;
    lat?: number;
    lng?: number;
  }>;
  const restaurants = evalRes.body.restaurants as Array<{
    id: string;
    token: string;
    menu_items: Array<{ id: string; price: number }>;
  }>;
  const customers = evalRes.body.customers as Array<{ id: string; token: string }>;

  // Initialize moving coordinates for riders
  const riderPositions = new Map(
    riders.map((r) => [
      r.id,
      {
        lat: 30.9 + (Math.random() - 0.5) * 0.02,
        lng: 75.85 + (Math.random() - 0.5) * 0.02,
      },
    ])
  );

  let locationPingsSent = 0;
  let running = true;

  // 3. Periodically send rider location pings every 5 seconds
  const locationLoop = setInterval(() => {
    if (!running) return;
    void Promise.allSettled(
      riders.map((r) => {
        const pos = riderPositions.get(r.id)!;
        pos.lat += (Math.random() - 0.5) * 0.001;
        pos.lng += (Math.random() - 0.5) * 0.001;
        locationPingsSent++;
        return request(app)
          .post(`/api/riders/${r.id}/location`)
          .set('Authorization', `Bearer ${r.token}`)
          .send({ lat: pos.lat, lng: pos.lng });
      })
    );
  }, PING_INTERVAL_MS);

  // 2 & 4. Create orders, pay via webhook, accept, and mark READY
  const readyTimestamps = new Map<string, number>();
  const dispatchLatenciesMs: number[] = [];
  let assignmentConflicts = 0;
  let offersAccepted = 0;
  let offersRejected = 0;

  const orderIds: string[] = [];
  const batchSize = 40;

  for (let start = 0; start < NUM_ORDERS; start += batchSize) {
    const end = Math.min(start + batchSize, NUM_ORDERS);
    await Promise.all(
      Array.from({ length: end - start }, (_, idx) => start + idx).map(async (i) => {
        const customer = customers[i % customers.length]!;
        const restaurant = restaurants[i % restaurants.length]!;
        const menuItem = restaurant.menu_items[0]!;

        const orderRes = await request(app)
          .post('/api/orders')
          .set('Authorization', `Bearer ${customer.token}`)
          .set('Idempotency-Key', `sim-order-${i}`)
          .send({
            restaurantId: restaurant.id,
            items: [{ menuItemId: menuItem.id, quantity: 1 }],
            deliveryLat: 30.905 + (Math.random() - 0.5) * 0.02,
            deliveryLng: 75.855 + (Math.random() - 0.5) * 0.02,
          });

        const orderId = orderRes.body.id as string;
        orderIds.push(orderId);

        const payBody = JSON.stringify({
          id: `sim_evt_${i}`,
          type: 'payment.succeeded',
          data: { order_id: orderId, amount: menuItem.price },
        });
        await request(app)
          .post('/api/payments/webhook')
          .set('Content-Type', 'application/json')
          .set('X-Signature', signWebhook(payBody))
          .send(payBody);

        await request(app)
          .post(`/api/orders/${orderId}/status`)
          .set('Authorization', `Bearer ${restaurant.token}`)
          .send({ status: 'ACCEPTED' });

        readyTimestamps.set(orderId, Date.now());
        await request(app)
          .post(`/api/orders/${orderId}/status`)
          .set('Authorization', `Bearer ${restaurant.token}`)
          .send({ status: 'READY' });
      })
    );
  }

  // 5 & 6. Simulate rider polling offers, random acceptances, and rejections/timeouts
  const riderById = new Map(riders.map((r) => [r.id, r]));
  const simDeadline = Date.now() + 45000;

  while (Date.now() < simDeadline) {
    const assignedCount = await prisma.order.count({ where: { riderId: { not: null } } });
    if (assignedCount >= NUM_ORDERS) break;

    const pendingOffers = await prisma.dispatchOffer.findMany({
      where: { status: 'PENDING', expiresAt: { gt: new Date() } },
    });

    if (pendingOffers.length === 0) {
      await new Promise((r) => setTimeout(r, 150));
      continue;
    }

    await Promise.allSettled(
      pendingOffers.map(async (offer) => {
        const rider = riderById.get(offer.riderId)!;
        if (Math.random() < REJECT_PROBABILITY) {
          const rej = await request(app)
            .post(`/api/riders/${rider.id}/offers/${offer.id}/reject`)
            .set('Authorization', `Bearer ${rider.token}`);
          if (rej.status === 200) offersRejected++;
          return;
        }

        const acc = await request(app)
          .post(`/api/riders/${rider.id}/offers/${offer.id}/accept`)
          .set('Authorization', `Bearer ${rider.token}`);

        if (acc.status === 200) {
          offersAccepted++;
          const readyAt = readyTimestamps.get(offer.orderId);
          if (readyAt) {
            dispatchLatenciesMs.push(Date.now() - readyAt);
          }
        } else if (acc.status === 409) {
          assignmentConflicts++;
        }
      })
    );
  }

  running = false;
  clearInterval(locationLoop);

  // 7-10. Audit invariants & print final report
  const dbRiders = await prisma.rider.findMany();
  const activeAssignments = await prisma.riderAssignment.findMany({
    where: { status: 'ACTIVE' },
  });

  const capacityViolations = dbRiders.filter((r) => r.activeOrders > r.capacity).length;
  const orderAssignCounts = new Map<string, number>();
  for (const a of activeAssignments) {
    orderAssignCounts.set(a.orderId, (orderAssignCounts.get(a.orderId) ?? 0) + 1);
  }
  const doubleAssignments = Array.from(orderAssignCounts.values()).filter((c) => c > 1).length;

  dispatchLatenciesMs.sort((a, b) => a - b);
  const avgLatency =
    dispatchLatenciesMs.length > 0
      ? Math.round(
          dispatchLatenciesMs.reduce((a, b) => a + b, 0) / dispatchLatenciesMs.length
        )
      : 0;
  const p95Latency =
    dispatchLatenciesMs.length > 0
      ? dispatchLatenciesMs[Math.floor(dispatchLatenciesMs.length * 0.95)]!
      : 0;

  console.log('\n================ TOMATO LIVE SIMULATION REPORT ================');
  console.log(`Riders Simulated:          ${NUM_RIDERS} (capacity=${RIDER_CAPACITY})`);
  console.log(`Orders Created & Ready:    ${NUM_ORDERS}`);
  console.log(`Orders Assigned:           ${activeAssignments.length}`);
  console.log(`Offers Accepted:           ${offersAccepted}`);
  console.log(`Offers Rejected/Timeout:   ${offersRejected}`);
  console.log(`Location Pings Sent:       ${locationPingsSent}`);
  console.log(`Dispatch Latency (avg):    ${avgLatency} ms`);
  console.log(`Dispatch Latency (p95):    ${p95Latency} ms`);
  console.log(`Assignment Conflicts (409):${assignmentConflicts}`);
  console.log(`Double Assignments:        ${doubleAssignments}`);
  console.log(`Rider Capacity Violations: ${capacityViolations}`);
  console.log('===============================================================\n');

  await dispatchWorker.close();
  await expiryWorker.close();
  await closeQueues();
  await closeRedisConnections();
  await disconnectPrisma();
}

runSimulation().catch(async (err) => {
  console.error('Simulation failed:', err);
  await closeQueues();
  await closeRedisConnections();
  await disconnectPrisma();
  process.exit(1);
});
