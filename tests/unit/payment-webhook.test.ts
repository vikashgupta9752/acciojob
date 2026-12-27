import crypto from 'crypto';
import { describe, expect, it } from 'vitest';
import { env } from '../../src/config/env.js';
import { verifyWebhookSignature } from '../../src/modules/payments/payments.service.js';
import { AppError } from '../../src/utils/errors.js';

function signBody(body: string, timestamp: number, secret = env.PAYMENT_WEBHOOK_SECRET): string {
  const sig = crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${body}`)
    .digest('hex');
  return `t=${timestamp},v1=${sig}`;
}

describe('Payment Webhook HMAC Verification', () => {
  const payload = JSON.stringify({
    id: 'evt_test_1',
    type: 'payment.succeeded',
    data: { order_id: 'ord_1', amount: 250 },
  });

  it('accepts valid HMAC-SHA256 signature within tolerance window', () => {
    const now = Math.floor(Date.now() / 1000);
    const header = signBody(payload, now);
    expect(() => verifyWebhookSignature(Buffer.from(payload, 'utf8'), header, now)).not.toThrow();
  });

  it('rejects forged signatures', () => {
    const now = Math.floor(Date.now() / 1000);
    const header = signBody(payload, now, 'wrong_secret');
    try {
      verifyWebhookSignature(Buffer.from(payload, 'utf8'), header, now);
      expect.fail('Should reject wrong secret');
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).statusCode).toBe(401);
    }
  });

  it('rejects stale/expired timestamps', () => {
    const now = Math.floor(Date.now() / 1000);
    const staleTimestamp = now - 600;
    const header = signBody(payload, staleTimestamp);
    try {
      verifyWebhookSignature(Buffer.from(payload, 'utf8'), header, now);
      expect.fail('Should reject expired timestamp');
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).statusCode).toBe(401);
    }
  });

  it('rejects missing or malformed X-Signature header', () => {
    const now = Math.floor(Date.now() / 1000);
    expect(() => verifyWebhookSignature(Buffer.from(payload, 'utf8'), undefined, now)).toThrow();
    expect(() =>
      verifyWebhookSignature(Buffer.from(payload, 'utf8'), 'invalid-header', now)
    ).toThrow();
  });
});
