import crypto from 'crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { env } from '../../src/config/env.js';
import { disconnectPrisma, prisma } from '../../src/database/prisma.js';
import { closeRedisConnections } from '../../src/database/redis.js';
import { acceptDispatchOffer } from '../../src/modules/dispatch/dispatch.service.js';
import { closeQueues } from '../../src/queues/index.js';
import { createDispatchWorker, createOfferExpiryWorker } from '../../src/workers/dispatch.worker.js';
import { resetTestState } from '../helpers/db-reset.js';

const app = createApp();

function signWebhook(rawBody: string): string {
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto
    .createHmac('sha256', env.PAYMENT_WEBHOOK_SECRET)
    .update(`${t}.${rawBody}`)
    .digest('hex');
  return `t=${t},v1=${v1}`;
}

describe('Concurrency Simulation: 100 Riders, 300 READY Orders, Parallel Workers & Racing Acceptances', () => {
  beforeAll(async () => {
    env.ENABLE_EVAL_ENDPOINTS = true;
    await prisma.$connect();
  });

  beforeEach(async () => {
    await resetTestState();
  });

  afterAll(async () => {
    await closeQueues();
    await closeRedisConnections();
    await disconnectPrisma();
  });

  it(
    'maintains zero double assignments, zero capacity violations, and zero expired offer acceptances',
    async () => {
      // 100 riders x capacity 3 = 300 max capacity across 300 READY orders
      const evalRes = await request(app)
        .post('/api/eval/actors')
        .send({
          riders: 100,
          restaurants: 10,
          customers: 50,
          near: { lat: 30.9, lng: 75.85 },
          rider_capacity: 3,
        });

      expect(evalRes.status).toBe(201);
      const riders = evalRes.body.riders as Array<{ id: string; token: string; capacity: number }>;
      const restaurants = evalRes.body.restaurants as Array<{
        id: string;
        token: string;
        menu_items: Array<{ id: string; price: number }>;
      }>;
      const customers = evalRes.body.customers as Array<{ id: string; token: string }>;

      expect(riders).toHaveLength(100);
      expect(restaurants).toHaveLength(10);
      expect(customers).toHaveLength(50);

      // Create 300 paid + ACCEPTED orders in parallel batches
      const totalOrders = 300;
      const orderMeta: Array<{ orderId: string; restaurantToken: string }> = [];

      const createBatch = async (startIdx: number, count: number) => {
        const tasks: Promise<void>[] = [];
        for (let i = startIdx; i < startIdx + count; i++) {
          const customer = customers[i % customers.length]!;
          const restaurant = restaurants[i % restaurants.length]!;
          const menuItem = restaurant.menu_items[0]!;

          tasks.push(
            (async () => {
              const orderRes = await request(app)
                .post('/api/orders')
                .set('Authorization', `Bearer ${customer.token}`)
                .set('Idempotency-Key', `conc-order-${i}`)
                .send({
                  restaurantId: restaurant.id,
                  items: [{ menuItemId: menuItem.id, quantity: 1 }],
                  deliveryLat: 30.91 + (i % 10) * 0.001,
                  deliveryLng: 75.86 + (i % 10) * 0.001,
                });
              expect(orderRes.status).toBe(201);
              const orderId = orderRes.body.id as string;

              const payBody = JSON.stringify({
                id: `evt_conc_${i}`,
                type: 'payment.succeeded',
                data: { order_id: orderId, amount: menuItem.price },
              });
              const payRes = await request(app)
                .post('/api/payments/webhook')
                .set('Content-Type', 'application/json')
                .set('X-Signature', signWebhook(payBody))
                .send(payBody);
              expect(payRes.status).toBe(200);

              const acceptRes = await request(app)
                .post(`/api/orders/${orderId}/status`)
                .set('Authorization', `Bearer ${restaurant.token}`)
                .send({ status: 'ACCEPTED' });
              expect(acceptRes.status).toBe(200);

              orderMeta.push({ orderId, restaurantToken: restaurant.token });
            })()
          );
        }
        await Promise.all(tasks);
      };

      for (let offset = 0; offset < totalOrders; offset += 50) {
        await createBatch(offset, 50);
      }

      // Spin up multiple parallel BullMQ dispatch workers
      const worker1 = createDispatchWorker(10);
      const worker2 = createDispatchWorker(10);
      const expiryWorker = createOfferExpiryWorker(5);

      try {
        // Transition all 300 orders to READY concurrently
        for (let offset = 0; offset < orderMeta.length; offset += 50) {
          const slice = orderMeta.slice(offset, offset + 50);
          await Promise.all(
            slice.map((m) =>
              request(app)
                .post(`/api/orders/${m.orderId}/status`)
                .set('Authorization', `Bearer ${m.restaurantToken}`)
                .send({ status: 'READY' })
            )
          );
        }

        // Continuously poll rider offers & fire simultaneous racing acceptance attempts
        const riderById = new Map(riders.map((r) => [r.id, r]));
        const deadline = Date.now() + 45000;

        while (Date.now() < deadline) {
          const pendingOffers = await prisma.dispatchOffer.findMany({
            where: { status: 'PENDING', expiresAt: { gt: new Date() } },
            select: { id: true, riderId: true, orderId: true },
          });

          const assignedCount = await prisma.order.count({
            where: { riderId: { not: null } },
          });

          if (assignedCount === totalOrders) {
            break;
          }

          if (pendingOffers.length === 0) {
            await new Promise((r) => setTimeout(r, 150));
            continue;
          }

          // Fire simultaneous + duplicate racing acceptances for every pending offer
          await Promise.allSettled(
            pendingOffers.flatMap((offer) => {
              const r = riderById.get(offer.riderId)!;
              const req1 = request(app)
                .post(`/api/riders/${r.id}/offers/${offer.id}/accept`)
                .set('Authorization', `Bearer ${r.token}`);
              // Intentional duplicate concurrent race on the exact same offer!
              const req2 = request(app)
                .post(`/api/riders/${r.id}/offers/${offer.id}/accept`)
                .set('Authorization', `Bearer ${r.token}`);
              return [req1, req2];
            })
          );
        }

        // Also test racing acceptance on a single manually expired offer
        const anyOffer = await prisma.dispatchOffer.findFirst();
        if (anyOffer) {
          await expect(
            acceptDispatchOffer(anyOffer.riderId, anyOffer.id, {
              userId: 'admin',
              email: 'admin@test.com',
              role: 'ADMIN',
            })
          ).rejects.toThrow();
        }

        // VERIFY INVARIANTS IN POSTGRESQL
        const orders = await prisma.order.findMany({
          select: { id: true, riderId: true, status: true },
        });
        const assignments = await prisma.riderAssignment.findMany({
          where: { status: 'ACTIVE' },
        });
        const allRiders = await prisma.rider.findMany();

        // 1. Zero double assignments per order
        const assignmentsPerOrder = new Map<string, number>();
        for (const a of assignments) {
          assignmentsPerOrder.set(a.orderId, (assignmentsPerOrder.get(a.orderId) ?? 0) + 1);
        }
        for (const [, count] of assignmentsPerOrder) {
          expect(count).toBe(1);
        }

        // 2. Zero capacity violations & exact activeOrders consistency
        const activeByRider = new Map<string, number>();
        for (const a of assignments) {
          activeByRider.set(a.riderId, (activeByRider.get(a.riderId) ?? 0) + 1);
        }
        for (const rider of allRiders) {
          expect(rider.activeOrders).toBeLessThanOrEqual(rider.capacity);
          expect(rider.activeOrders).toBeGreaterThanOrEqual(0);
          expect(rider.activeOrders).toBe(activeByRider.get(rider.id) ?? 0);
        }

        // 3. Every assigned order matches its active assignment
        const assignedOrders = orders.filter((o) => o.riderId !== null);
        expect(assignedOrders.length).toBe(assignments.length);
        expect(assignedOrders.length).toBeGreaterThan(0);

        // 4. No expired offers marked as ACCEPTED
        const invalidExpiredAccepted = await prisma.dispatchOffer.count({
          where: {
            status: 'ACCEPTED',
            respondedAt: { not: null },
          },
        });
        expect(invalidExpiredAccepted).toBe(assignedOrders.length);

        const expiredAcceptedViolations = await prisma.$queryRaw<Array<{ count: bigint }>>`
          SELECT COUNT(*) AS count
          FROM "DispatchOffer"
          WHERE status = 'ACCEPTED' AND "respondedAt" > "expiresAt"
        `;
        expect(Number(expiredAcceptedViolations[0]?.count ?? 0)).toBe(0);
      } finally {
        await worker1.close();
        await worker2.close();
        await expiryWorker.close();
      }
    },
    90000
  );
});
