import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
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

let connectionInstance: Redis | null = null;
const initializedQueues: Array<Queue<unknown>> = [];

function getConnection(): Redis {
  if (!connectionInstance) {
    connectionInstance = createBullMQConnection();
  }
  return connectionInstance;
}

/**
 * Lazily instantiates BullMQ queues on first operation so importing app.ts
 * in serverless environments does not eagerly open Redis connections at boot.
 */
function createLazyQueue<T>(name: string): Queue<T> {
  let instance: Queue<T> | null = null;

  const getInstance = (): Queue<T> => {
    if (!instance) {
      instance = new Queue<T>(name, {
        connection: getConnection(),
        defaultJobOptions: {
          removeOnComplete: 500,
          removeOnFail: 500,
        },
      });
      initializedQueues.push(instance as Queue<unknown>);
    }
    return instance;
  };

  return new Proxy({} as Queue<T>, {
    get(_target, prop) {
      const target = getInstance();
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

export const dispatchQueue = createLazyQueue<DispatchJobData>(QUEUE_NAMES.DISPATCH);
export const offerExpiryQueue = createLazyQueue<OfferExpiryJobData>(QUEUE_NAMES.OFFER_EXPIRY);
export const orderEventsQueue = createLazyQueue<OrderEventJobData>(QUEUE_NAMES.ORDER_EVENTS);

export async function closeQueues(): Promise<void> {
  await Promise.allSettled(initializedQueues.map((q) => q.close()));
  if (connectionInstance) {
    await connectionInstance.quit().catch(() => {});
    connectionInstance = null;
  }
}
