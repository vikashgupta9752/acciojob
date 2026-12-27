import { Worker } from 'bullmq';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { disconnectPrisma, prisma } from '../database/prisma.js';
import { closeRedisConnections, createBullMQConnection } from '../database/redis.js';
import { closeQueues, OrderEventJobData, QUEUE_NAMES } from '../queues/index.js';
import { createDispatchWorker, createOfferExpiryWorker } from './dispatch.worker.js';

export function createOrderEventsWorker(): Worker<OrderEventJobData> {
  const worker = new Worker<OrderEventJobData>(
    QUEUE_NAMES.ORDER_EVENTS,
    async (job) => {
      logger.debug({ jobId: job.id, event: job.data }, 'Processed order event');
    },
    {
      connection: createBullMQConnection(),
      concurrency: 5,
    }
  );
  return worker;
}

/**
 * Periodically marks riders offline in PostgreSQL if they have not sent a
 * location ping in the last RIDER_OFFLINE_THRESHOLD_MS (60 seconds).
 */
export function startStaleRiderSweeper(): NodeJS.Timeout {
  return setInterval(async () => {
    try {
      const cutoff = new Date(Date.now() - env.RIDER_OFFLINE_THRESHOLD_MS);
      await prisma.rider.updateMany({
        where: {
          isOnline: true,
          OR: [{ lastLocationAt: { lt: cutoff } }, { lastLocationAt: null }],
        },
        data: { isOnline: false },
      });
    } catch (err) {
      logger.error({ err }, 'Stale rider sweeper error');
    }
  }, 15000);
}

// Standalone worker entrypoint when running `node dist/workers/index.js`
const isMainModule =
  typeof process !== 'undefined' &&
  process.argv[1] &&
  (process.argv[1].endsWith('workers/index.ts') ||
    process.argv[1].endsWith('workers\\index.ts') ||
    process.argv[1].endsWith('workers/index.js') ||
    process.argv[1].endsWith('workers\\index.js'));

if (isMainModule) {
  const dispatchWorker = createDispatchWorker(10);
  const expiryWorker = createOfferExpiryWorker(10);
  const eventsWorker = createOrderEventsWorker();
  const sweeper = startStaleRiderSweeper();

  logger.info('Tomato Live background workers started');

  const shutdown = async () => {
    logger.info('Shutting down background workers...');
    clearInterval(sweeper);
    await Promise.allSettled([
      dispatchWorker.close(),
      expiryWorker.close(),
      eventsWorker.close(),
    ]);
    await closeQueues();
    await closeRedisConnections();
    await disconnectPrisma();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
