import { Queue } from 'bullmq';
import { createBullMQConnection } from '../database/redis.js';

export const QUEUE_NAMES = {
  DISPATCH: 'order-dispatch',
  OFFER_EXPIRY: 'dispatch-offer-expiry',
  ORDER_EVENTS: 'order-events',
} as const;

export interface DispatchJobData {
  orderId: string;
  attempt?: number;
}

export interface OfferExpiryJobData {
  offerId: string;
  orderId: string;
}

export interface OrderEventJobData {
  eventType: 'ORDER_PLACED' | 'PAYMENT_SUCCEEDED' | 'ORDER_STATUS_CHANGED' | 'RIDER_ASSIGNED';
  orderId: string;
  userId?: string;
  payload: Record<string, unknown>;
}

const connection = createBullMQConnection();

export const dispatchQueue = new Queue<DispatchJobData>(QUEUE_NAMES.DISPATCH, {
  connection,
  defaultJobOptions: {
    removeOnComplete: 500,
    removeOnFail: 500,
  },
});

export const offerExpiryQueue = new Queue<OfferExpiryJobData>(QUEUE_NAMES.OFFER_EXPIRY, {
  connection,
  defaultJobOptions: {
    removeOnComplete: 500,
    removeOnFail: 500,
  },
});

export const orderEventsQueue = new Queue<OrderEventJobData>(QUEUE_NAMES.ORDER_EVENTS, {
  connection,
  defaultJobOptions: {
    removeOnComplete: 500,
    removeOnFail: 500,
  },
});

export async function closeQueues(): Promise<void> {
  await Promise.allSettled([
    dispatchQueue.close(),
    offerExpiryQueue.close(),
    orderEventsQueue.close(),
    connection.quit(),
  ]);
}
