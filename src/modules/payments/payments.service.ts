import crypto from 'crypto';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { prisma } from '../../database/prisma.js';
import { orderEventsQueue } from '../../queues/index.js';
import { Errors } from '../../utils/errors.js';

const webhookPayloadSchema = z.object({
  id: z.string().min(1),
  type: z.string().min(1),
  data: z.object({
    order_id: z.string().min(1),
    amount: z.number().nonnegative(),
  }),
});

export function parseSignatureHeader(headerValue: string | undefined): {
  timestamp: number;
  signatureHex: string;
} {
  if (!headerValue) {
    throw Errors.unauthorized('Missing X-Signature header');
  }

  const parts = headerValue.split(',').map((p) => p.trim());
  let tStr: string | undefined;
  let v1Str: string | undefined;

  for (const part of parts) {
    if (part.startsWith('t=')) {
      tStr = part.slice(2);
    } else if (part.startsWith('v1=')) {
      v1Str = part.slice(3);
    }
  }

  if (!tStr || !v1Str || !/^\d+$/.test(tStr) || !/^[0-9a-fA-F]+$/.test(v1Str)) {
    throw Errors.unauthorized('Malformed X-Signature header');
  }

  return {
    timestamp: Number(tStr),
    signatureHex: v1Str.toLowerCase(),
  };
}

export function verifyWebhookSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  nowSeconds = Math.floor(Date.now() / 1000)
): void {
  const { timestamp, signatureHex } = parseSignatureHeader(signatureHeader);

  if (Math.abs(nowSeconds - timestamp) > env.WEBHOOK_TOLERANCE_SECONDS) {
    throw Errors.unauthorized('Webhook timestamp is outside the allowed tolerance window');
  }

  const signedPayload = `${timestamp}.${rawBody.toString('utf8')}`;
  const expectedHex = crypto
    .createHmac('sha256', env.PAYMENT_WEBHOOK_SECRET)
    .update(signedPayload)
    .digest('hex');

  const receivedBuf = Buffer.from(signatureHex, 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');

  if (receivedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(receivedBuf, expectedBuf)) {
    throw Errors.unauthorized('Invalid webhook signature');
  }
}

export async function processPaymentWebhook(rawBody: Buffer, signatureHeader: string | undefined) {
  verifyWebhookSignature(rawBody, signatureHeader);

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw Errors.badRequest('INVALID_JSON', 'Invalid JSON webhook body');
  }

  const payload = webhookPayloadSchema.parse(parsedJson);

  try {
    const result = await prisma.$transaction(async (tx) => {
      // Insert WebhookEvent first; unique constraint on eventId prevents replay attacks
      await tx.webhookEvent.create({
        data: {
          eventId: payload.id,
          eventType: payload.type,
          payload: parsedJson as Prisma.InputJsonValue,
        },
      });

      // Lock the order row so concurrent webhooks cannot race
      const locked = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM "Order" WHERE id = ${payload.data.order_id} FOR UPDATE
      `;
      if (locked.length === 0) {
        throw Errors.notFound(`Order ${payload.data.order_id} not found`);
      }

      const order = await tx.order.findUniqueOrThrow({
        where: { id: payload.data.order_id },
        include: { customer: { select: { userId: true } } },
      });

      if (payload.type === 'payment.succeeded') {
        const expectedCents = Math.round(Number(order.total) * 100);
        const receivedCents = Math.round(payload.data.amount * 100);

        if (expectedCents !== receivedCents) {
          throw Errors.badRequest(
            'AMOUNT_MISMATCH',
            `Payment amount ${payload.data.amount} does not match order total ${Number(order.total)}`
          );
        }

        if (order.paymentStatus === 'SUCCEEDED') {
          throw Errors.conflict(
            'ORDER_ALREADY_PAID',
            'Payment has already been verified for this order'
          );
        }

        await tx.order.update({
          where: { id: order.id },
          data: { paymentStatus: 'SUCCEEDED' },
        });

        await tx.payment.updateMany({
          where: { orderId: order.id, status: 'PENDING' },
          data: {
            status: 'SUCCEEDED',
            providerReference: payload.id,
          },
        });

        await tx.notification.create({
          data: {
            userId: order.customer.userId,
            type: 'PAYMENT_SUCCEEDED',
            title: 'Payment Confirmed',
            message: `Payment of ${Number(order.total)} succeeded for order ${order.id}.`,
            metadata: { orderId: order.id, eventId: payload.id },
          },
        });

        return {
          orderId: order.id,
          paymentStatus: 'SUCCEEDED' as const,
          userId: order.customer.userId,
        };
      }

      if (payload.type === 'payment.failed') {
        await tx.order.update({
          where: { id: order.id },
          data: { paymentStatus: 'FAILED' },
        });
        await tx.payment.updateMany({
          where: { orderId: order.id, status: 'PENDING' },
          data: { status: 'FAILED', providerReference: payload.id },
        });
        return {
          orderId: order.id,
          paymentStatus: 'FAILED' as const,
          userId: order.customer.userId,
        };
      }

      return {
        orderId: order.id,
        paymentStatus: order.paymentStatus,
        userId: order.customer.userId,
      };
    });

    if (result.paymentStatus === 'SUCCEEDED') {
      await orderEventsQueue
        .add('payment-succeeded', {
          eventType: 'PAYMENT_SUCCEEDED',
          orderId: result.orderId,
          userId: result.userId,
          payload: { eventId: payload.id },
        })
        .catch(() => {});
    }

    return {
      success: true,
      received: true,
      event_id: payload.id,
      order_id: result.orderId,
      payment_status: result.paymentStatus,
    };
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      throw Errors.conflict(
        'DUPLICATE_WEBHOOK_EVENT',
        `Webhook event ${payload.id} has already been processed`
      );
    }
    throw err;
  }
}
