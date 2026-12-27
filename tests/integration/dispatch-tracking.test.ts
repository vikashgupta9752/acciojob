import crypto from 'crypto';
import http from 'http';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { env } from '../../src/config/env.js';
import { disconnectPrisma, prisma } from '../../src/database/prisma.js';
import { closeRedisConnections, REDIS_KEYS, redis } from '../../src/database/redis.js';
import { trackingGateway } from '../../src/gateways/tracking.gateway.js';
import { processDispatchOrder, processOfferExpiry } from '../../src/modules/dispatch/dispatch.service.js';
import { closeQueues } from '../../src/queues/index.js';
import { createDispatchWorker, createOfferExpiryWorker } from '../../src/workers/dispatch.worker.js';
import { resetTestState } from '../helpers/db-reset.js';

const app = createApp();

function signWebhook(body: string) {
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto
    .createHmac('sha256', env.PAYMENT_WEBHOOK_SECRET)
    .update(`${t}.${body}`)
    .digest('hex');
  return `t=${t},v1=${v1}`;
}

async function waitFor<T>(
  fn: () => Promise<T | null | undefined>,
  timeoutMs = 10000,
  intervalMs = 100
): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting after ${timeoutMs}ms`);
}

describe('Integration: Dispatch Engine & SSE Tracking', () => {
  beforeAll(async () => {
    await prisma.$connect();
    await trackingGateway.init();
  });

  beforeEach(async () => {
    await resetTestState();
  });

  afterAll(async () => {
    await trackingGateway.shutdown();
    await closeQueues();
    await closeRedisConnections();
    await disconnectPrisma();
  });

  async function createPaidReadyOrder() {
    const cust = await request(app).post('/api/auth/register').send({
      email: 'track-cust@test.com',
      password: 'Password123',
      name: 'Track Cust',
      role: 'CUSTOMER',
    });
    const rest = await request(app).post('/api/auth/register').send({
      email: 'track-rest@test.com',
      password: 'Password123',
      name: 'Track Rest',
      role: 'RESTAURANT',
      lat: 30.9,
      lng: 75.85,
    });
    const menu = await request(app)
      .post(`/api/restaurants/${rest.body.user.actorId}/menu`)
      .set('Authorization', `Bearer ${rest.body.token}`)
      .send({ name: 'Burger', price: 250 });

    const order = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cust.body.token}`)
      .set('Idempotency-Key', `idem-${Date.now()}`)
      .send({
        restaurantId: rest.body.user.actorId,
        items: [{ menuItemId: menu.body.data.id, quantity: 1 }],
        deliveryLat: 30.93,
        deliveryLng: 75.87,
      });

    const payBody = JSON.stringify({
      id: `evt_${Date.now()}`,
      type: 'payment.succeeded',
      data: { order_id: order.body.id, amount: 250 },
    });
    await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhook(payBody))
      .send(payBody);

    await request(app)
      .post(`/api/orders/${order.body.id}/status`)
      .set('Authorization', `Bearer ${rest.body.token}`)
      .send({ status: 'ACCEPTED' });

    return {
      orderId: order.body.id as string,
      customerToken: cust.body.token as string,
      restaurantToken: rest.body.token as string,
    };
  }

  it('selects nearest online rider, ignores offline & full-capacity riders, handles expiry and cross-rider rejection', async () => {
    const dispatchWorker = createDispatchWorker(2);
    const expiryWorker = createOfferExpiryWorker(2);

    try {
      const { orderId, restaurantToken } = await createPaidReadyOrder();

      // Create 3 riders:
      // R1: very close, but OFFLINE (>60s stale ping)
      // R2: very close, ONLINE, but AT FULL CAPACITY (activeOrders=1, capacity=1)
      // R3: slightly farther, ONLINE with capacity -> MUST be chosen first
      // R4: farther, ONLINE with capacity -> backup if R3 expires
      const registerRider = async (email: string, capacity: number) => {
        const res = await request(app).post('/api/auth/register').send({
          email,
          password: 'Password123',
          name: email,
          role: 'RIDER',
          capacity,
        });
        return { id: res.body.user.actorId as string, token: res.body.token as string };
      };

      const r1 = await registerRider('r1@test.com', 2);
      const r2 = await registerRider('r2@test.com', 1);
      const r3 = await registerRider('r3@test.com', 2);
      const r4 = await registerRider('r4@test.com', 2);

      // R1: stale 120s ago
      await redis.geoadd(REDIS_KEYS.RIDER_LOCATIONS_GEO, 75.8501, 30.9001, r1.id);
      await redis.zadd(REDIS_KEYS.RIDER_LAST_SEEN_ZSET, Date.now() - 120000, r1.id);
      await prisma.rider.update({
        where: { id: r1.id },
        data: { isOnline: true, lastLocationAt: new Date(Date.now() - 120000) },
      });

      // R2: online but full capacity
      await request(app)
        .post(`/api/riders/${r2.id}/location`)
        .set('Authorization', `Bearer ${r2.token}`)
        .send({ lat: 30.9002, lng: 75.8502 });
      await prisma.rider.update({ where: { id: r2.id }, data: { activeOrders: 1 } });

      // R3: ~0.5km away
      await request(app)
        .post(`/api/riders/${r3.id}/location`)
        .set('Authorization', `Bearer ${r3.token}`)
        .send({ lat: 30.904, lng: 75.854 });

      // R4: ~1.5km away
      await request(app)
        .post(`/api/riders/${r4.id}/location`)
        .set('Authorization', `Bearer ${r4.token}`)
        .send({ lat: 30.912, lng: 75.862 });

      // Mark order READY -> triggers async BullMQ dispatch
      const readyRes = await request(app)
        .post(`/api/orders/${orderId}/status`)
        .set('Authorization', `Bearer ${restaurantToken}`)
        .send({ status: 'READY' });
      expect(readyRes.status).toBe(200);

      // Wait for R3 to receive the offer
      const r3Offer = await waitFor(async () => {
        const res = await request(app)
          .get(`/api/riders/${r3.id}/offers`)
          .set('Authorization', `Bearer ${r3.token}`);
        return res.body.offers?.[0];
      });
      expect(r3Offer.order_id).toBe(orderId);

      // R4 cannot accept R3's offer
      const stealRes = await request(app)
        .post(`/api/riders/${r4.id}/offers/${r3Offer.offer_id}/accept`)
        .set('Authorization', `Bearer ${r4.token}`);
      expect(stealRes.status).toBe(403);

      // Simulate R3 offer past 30s deadline -> accepting expired offer MUST return 409
      await prisma.dispatchOffer.update({
        where: { id: r3Offer.offer_id },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });

      const expiredAccept = await request(app)
        .post(`/api/riders/${r3.id}/offers/${r3Offer.offer_id}/accept`)
        .set('Authorization', `Bearer ${r3.token}`);
      expect(expiredAccept.status).toBe(409);

      // Trigger expiry handler -> marks R3 offer EXPIRED and dispatches to R4
      await processOfferExpiry(r3Offer.offer_id, orderId);

      const r4Offer = await waitFor(async () => {
        const res = await request(app)
          .get(`/api/riders/${r4.id}/offers`)
          .set('Authorization', `Bearer ${r4.token}`);
        return res.body.offers?.[0];
      });
      expect(r4Offer.order_id).toBe(orderId);

      // R4 accepts offer
      const acceptRes = await request(app)
        .post(`/api/riders/${r4.id}/offers/${r4Offer.offer_id}/accept`)
        .set('Authorization', `Bearer ${r4.token}`);
      expect(acceptRes.status).toBe(200);
      expect(acceptRes.body.rider_id).toBe(r4.id);

      // Double acceptance rejected with 409
      const doubleAccept = await request(app)
        .post(`/api/riders/${r4.id}/offers/${r4Offer.offer_id}/accept`)
        .set('Authorization', `Bearer ${r4.token}`);
      expect(doubleAccept.status).toBe(409);
    } finally {
      await dispatchWorker.close();
      await expiryWorker.close();
    }
  });

  it('streams initial status, live rider location, and ETA via SSE and blocks unauthorized access', async () => {
    const { orderId, customerToken, restaurantToken } = await createPaidReadyOrder();

    const riderReg = await request(app).post('/api/auth/register').send({
      email: 'sse-rider@test.com',
      password: 'Password123',
      name: 'SSE Rider',
      role: 'RIDER',
    });
    const riderId = riderReg.body.user.actorId as string;
    const riderToken = riderReg.body.token as string;

    await request(app)
      .post(`/api/riders/${riderId}/location`)
      .set('Authorization', `Bearer ${riderToken}`)
      .send({ lat: 30.901, lng: 75.851 });

    await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'READY' });

    const dispatchRes = await processDispatchOrder(orderId, 1);
    expect(dispatchRes.dispatched).toBe(true);

    await request(app)
      .post(`/api/riders/${riderId}/offers/${dispatchRes.offerId}/accept`)
      .set('Authorization', `Bearer ${riderToken}`);

    // Start ephemeral HTTP server to test real streaming SSE
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      // Unauthorized rider cannot subscribe to tracking SSE
      const unauthRes = await fetch(`${baseUrl}/api/orders/${orderId}/track`, {
        headers: { Authorization: `Bearer ${riderToken}` },
      });
      expect(unauthRes.status).toBe(403);

      // Customer connects to SSE stream
      const controller = new AbortController();
      const sseRes = await fetch(`${baseUrl}/api/orders/${orderId}/track`, {
        headers: { Authorization: `Bearer ${customerToken}` },
        signal: controller.signal,
      });
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get('content-type')).toContain('text/event-stream');

      const reader = sseRes.body!.getReader();
      const decoder = new TextDecoder();
      let receivedText = '';

      // Read initial connected event
      const firstChunk = await reader.read();
      receivedText += decoder.decode(firstChunk.value, { stream: true });
      expect(receivedText).toContain('event: tracking');
      expect(receivedText).toContain(orderId);

      // Trigger rider location ping -> should stream updated coordinates & ETA
      await request(app)
        .post(`/api/riders/${riderId}/location`)
        .set('Authorization', `Bearer ${riderToken}`)
        .send({ lat: 30.915, lng: 75.86 });

      const deadline = Date.now() + 5000;
      while (!receivedText.includes('30.915') && Date.now() < deadline) {
        const chunk = await reader.read();
        if (chunk.done) break;
        receivedText += decoder.decode(chunk.value, { stream: true });
      }

      expect(receivedText).toContain('30.915');
      expect(receivedText).toContain('eta_minutes');
      controller.abort();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
