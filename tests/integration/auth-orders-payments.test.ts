import crypto from 'crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { env } from '../../src/config/env.js';
import { disconnectPrisma, prisma } from '../../src/database/prisma.js';
import { closeRedisConnections } from '../../src/database/redis.js';
import { closeQueues } from '../../src/queues/index.js';
import { resetTestState } from '../helpers/db-reset.js';

const app = createApp();

function createSignature(rawBody: string, timestamp = Math.floor(Date.now() / 1000)) {
  const sig = crypto
    .createHmac('sha256', env.PAYMENT_WEBHOOK_SECRET)
    .update(`${timestamp}.${rawBody}`)
    .digest('hex');
  return `t=${timestamp},v1=${sig}`;
}

describe('Integration: Auth, Orders, Payments, and Support', () => {
  beforeAll(async () => {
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

  async function seedActors() {
    const custRes = await request(app).post('/api/auth/register').send({
      email: 'cust1@test.com',
      password: 'Password123',
      name: 'Alice Customer',
      role: 'CUSTOMER',
    });

    const otherCustRes = await request(app).post('/api/auth/register').send({
      email: 'cust2@test.com',
      password: 'Password123',
      name: 'Bob Customer',
      role: 'CUSTOMER',
    });

    const restRes = await request(app).post('/api/auth/register').send({
      email: 'rest1@test.com',
      password: 'Password123',
      name: 'Tomato Kitchen',
      role: 'RESTAURANT',
      lat: 30.9,
      lng: 75.85,
    });

    const riderRes = await request(app).post('/api/auth/register').send({
      email: 'rider1@test.com',
      password: 'Password123',
      name: 'Sam Rider',
      role: 'RIDER',
      capacity: 2,
    });

    const menuRes = await request(app)
      .post(`/api/restaurants/${restRes.body.user.actorId}/menu`)
      .set('Authorization', `Bearer ${restRes.body.token}`)
      .send({ name: 'Special Pasta', price: 125, isAvailable: true });

    return {
      customer: { id: custRes.body.user.actorId, token: custRes.body.token },
      otherCustomer: { id: otherCustRes.body.user.actorId, token: otherCustRes.body.token },
      restaurant: { id: restRes.body.user.actorId, token: restRes.body.token },
      rider: { id: riderRes.body.user.actorId, token: riderRes.body.token },
      menuItemId: menuRes.body.data.id as string,
    };
  }

  it('enforces authentication, roles, and order ownership', async () => {
    const actors = await seedActors();

    // Missing JWT
    const noAuth = await request(app).post('/api/orders').send({});
    expect(noAuth.status).toBe(401);
    expect(noAuth.body.success).toBe(false);

    // Invalid JWT
    const badAuth = await request(app)
      .post('/api/orders')
      .set('Authorization', 'Bearer invalid.jwt.token')
      .send({});
    expect(badAuth.status).toBe(401);

    // Wrong role (rider trying to place order)
    const wrongRole = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${actors.rider.token}`)
      .set('Idempotency-Key', 'idem-wrong-role')
      .send({
        restaurantId: actors.restaurant.id,
        items: [{ menuItemId: actors.menuItemId, quantity: 1 }],
        deliveryLat: 30.91,
        deliveryLng: 75.86,
      });
    expect(wrongRole.status).toBe(403);

    // Valid order
    const orderRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${actors.customer.token}`)
      .set('Idempotency-Key', 'idem-1')
      .send({
        restaurantId: actors.restaurant.id,
        items: [{ menuItemId: actors.menuItemId, quantity: 2 }],
        deliveryLat: 30.91,
        deliveryLng: 75.86,
      });
    expect(orderRes.status).toBe(201);

    // Unauthorized order access by another customer
    const forbiddenOrder = await request(app)
      .get(`/api/orders/${orderRes.body.id}`)
      .set('Authorization', `Bearer ${actors.otherCustomer.token}`);
    expect(forbiddenOrder.status).toBe(403);
  });

  it('creates orders idempotently, calculates total on server, and blocks acceptance before payment', async () => {
    const actors = await seedActors();

    const payload = {
      restaurantId: actors.restaurant.id,
      items: [{ menuItemId: actors.menuItemId, quantity: 2 }],
      deliveryAddress: '123 Park Ave',
      deliveryLat: 30.91,
      deliveryLng: 75.86,
    };

    const first = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${actors.customer.token}`)
      .set('Idempotency-Key', 'checkout-key-001')
      .send(payload);

    expect(first.status).toBe(201);
    expect(first.body.status).toBe('PLACED');
    expect(first.body.total).toBe(250);
    expect(first.body.paymentStatus).toBe('PENDING');

    // Duplicate idempotency key returns original order without duplicating
    const second = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${actors.customer.token}`)
      .set('Idempotency-Key', 'checkout-key-001')
      .send(payload);

    expect(second.status).toBe(200);
    expect(second.body.id).toBe(first.body.id);

    const orderCount = await prisma.order.count();
    expect(orderCount).toBe(1);

    // Cannot accept before payment verified
    const acceptBeforePay = await request(app)
      .post(`/api/orders/${first.body.id}/status`)
      .set('Authorization', `Bearer ${actors.restaurant.token}`)
      .send({ status: 'ACCEPTED' });
    expect(acceptBeforePay.status).toBe(409);
  });

  it('verifies webhook HMAC signature, rejects replays/amount mismatch/stale timestamps, and enables acceptance', async () => {
    const actors = await seedActors();

    const orderRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${actors.customer.token}`)
      .set('Idempotency-Key', 'pay-order-1')
      .send({
        restaurantId: actors.restaurant.id,
        items: [{ menuItemId: actors.menuItemId, quantity: 2 }],
        deliveryLat: 30.91,
        deliveryLng: 75.86,
      });
    const orderId = orderRes.body.id as string;

    // 1. Invalid signature
    const badSigBody = JSON.stringify({
      id: 'evt_bad_sig',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 250 },
    });
    const badSigRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', `t=${Math.floor(Date.now() / 1000)},v1=deadbeef`)
      .send(badSigBody);
    expect(badSigRes.status).toBe(401);

    // 2. Expired timestamp
    const expiredTs = Math.floor(Date.now() / 1000) - 900;
    const expiredRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', createSignature(badSigBody, expiredTs))
      .send(badSigBody);
    expect(expiredRes.status).toBe(401);

    // 3. Amount mismatch
    const mismatchBody = JSON.stringify({
      id: 'evt_mismatch',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 100 },
    });
    const mismatchRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', createSignature(mismatchBody))
      .send(mismatchBody);
    expect(mismatchRes.status).toBe(400);

    // 4. Valid webhook
    const validBody = JSON.stringify({
      id: 'evt_valid_1',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 250 },
    });
    const validSig = createSignature(validBody);
    const validRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', validSig)
      .send(validBody);
    expect(validRes.status).toBe(200);
    expect(validRes.body.payment_status).toBe('SUCCEEDED');

    // 5. Duplicate webhook event rejected
    const replayRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', validSig)
      .send(validBody);
    expect(replayRes.status).toBe(409);

    // 6. Now restaurant can accept order
    const acceptRes = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${actors.restaurant.token}`)
      .send({ status: 'ACCEPTED' });
    expect(acceptRes.status).toBe(200);
    expect(acceptRes.body.status).toBe('ACCEPTED');

    // 7. Illegal skip transition ACCEPTED -> DELIVERED rejected with 409
    const illegalSkip = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${actors.restaurant.token}`)
      .send({ status: 'DELIVERED' });
    expect(illegalSkip.status).toBe(409);

    // 8. Support endpoint returns grounded data and enforces ownership
    const supportOther = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${actors.otherCustomer.token}`)
      .send({ question: 'Where is my order?', order_id: orderId });
    expect(supportOther.status).toBe(403);

    const supportOwner = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${actors.customer.token}`)
      .send({ question: 'Where is my order?', order_id: orderId });
    expect(supportOwner.status).toBe(200);
    expect(supportOwner.body.answer).toContain('ACCEPTED');
  });
});
