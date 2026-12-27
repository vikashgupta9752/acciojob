import { Redis } from 'ioredis';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';

export const REDIS_KEYS = {
  RIDER_LOCATIONS_GEO: 'riders:locations',
  RIDER_LAST_SEEN_ZSET: 'riders:last_seen',
  TRACKING_CHANNEL_PREFIX: 'tracking:order:',
} as const;

function createRedisClient(label: string, forBullMQ = false): Redis {
  const isTls = env.REDIS_URL.startsWith('rediss://');
  const client = new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: forBullMQ ? null : 3,
    enableReadyCheck: true,
    lazyConnect: true,
    connectTimeout: 5000,
    ...(isTls ? { tls: { rejectUnauthorized: false } } : {}),
  });

  client.on('error', (err) => {
    logger.error({ err, label }, 'Redis client error');
  });

  return client;
}

export const redis = createRedisClient('main');
export const redisPub = createRedisClient('publisher');

export function createBullMQConnection(): Redis {
  return createRedisClient('bullmq', true);
}

export function createSubscriberClient(): Redis {
  return createRedisClient('subscriber');
}

export async function closeRedisConnections(): Promise<void> {
  await Promise.allSettled([
    redis.status !== 'wait' ? redis.quit() : Promise.resolve(),
    redisPub.status !== 'wait' ? redisPub.quit() : Promise.resolve(),
  ]);
}
