import { prisma } from '../../src/database/prisma.js';
import { REDIS_KEYS, redis } from '../../src/database/redis.js';
import { dispatchQueue, offerExpiryQueue, orderEventsQueue } from '../../src/queues/index.js';

export async function resetTestState(): Promise<void> {
  await prisma.$executeRawUnsafe(`
    TRUNCATE TABLE
      "DelayClassification",
      "Notification",
      "OrderStatusHistory",
      "WebhookEvent",
      "Payment",
      "RiderAssignment",
      "DispatchOffer",
      "RiderLocation",
      "OrderItem",
      "Order",
      "MenuItem",
      "Rider",
      "Restaurant",
      "Customer",
      "User"
    RESTART IDENTITY CASCADE;
  `);

  await redis.del(REDIS_KEYS.RIDER_LOCATIONS_GEO, REDIS_KEYS.RIDER_LAST_SEEN_ZSET);
  await dispatchQueue.obliterate({ force: true }).catch(() => {});
  await offerExpiryQueue.obliterate({ force: true }).catch(() => {});
  await orderEventsQueue.obliterate({ force: true }).catch(() => {});
}
