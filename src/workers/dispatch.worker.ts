import { Worker } from 'bullmq';
import { logger } from '../config/logger.js';
import { createBullMQConnection } from '../database/redis.js';
import {
  processDispatchOrder,
  processOfferExpiry,
} from '../modules/dispatch/dispatch.service.js';
import { DispatchJobData, OfferExpiryJobData, QUEUE_NAMES } from '../queues/index.js';

export function createDispatchWorker(concurrency = 5): Worker<DispatchJobData> {
  const worker = new Worker<DispatchJobData>(
    QUEUE_NAMES.DISPATCH,
    async (job) => {
      const { orderId, attempt = 1 } = job.data;
      return processDispatchOrder(orderId, attempt);
    },
    {
      connection: createBullMQConnection(),
      concurrency,
    }
  );

  worker.on('failed', (job, err) => {
    logger.error({ jobId: job?.id, orderId: job?.data?.orderId, err }, 'Dispatch job failed');
  });

  return worker;
}

export function createOfferExpiryWorker(concurrency = 5): Worker<OfferExpiryJobData> {
  const worker = new Worker<OfferExpiryJobData>(
    QUEUE_NAMES.OFFER_EXPIRY,
    async (job) => {
      const { offerId, orderId } = job.data;
      return processOfferExpiry(offerId, orderId);
    },
    {
      connection: createBullMQConnection(),
      concurrency,
    }
  );

  worker.on('failed', (job, err) => {
    logger.error({ jobId: job?.id, offerId: job?.data?.offerId, err }, 'Offer expiry job failed');
  });

  return worker;
}
