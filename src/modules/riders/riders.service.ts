import { z } from 'zod';
import { prisma } from '../../database/prisma.js';
import { REDIS_KEYS, redis } from '../../database/redis.js';
import { trackingGateway } from '../../gateways/tracking.gateway.js';
import { AuthUser } from '../../types/index.js';
import { Errors } from '../../utils/errors.js';
import { calculateEtaMinutes } from '../../utils/geo.js';

export const updateLocationSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

export async function assertRiderOwnership(riderId: string, user: AuthUser) {
  const rider = await prisma.rider.findUnique({ where: { id: riderId } });
  if (!rider) {
    throw Errors.notFound('Rider not found');
  }
  if (user.role !== 'ADMIN' && rider.userId !== user.userId) {
    throw Errors.forbidden('You are not authorized to act on behalf of this rider');
  }
  return rider;
}

export async function updateRiderLocation(
  riderId: string,
  user: AuthUser,
  lat: number,
  lng: number
) {
  await assertRiderOwnership(riderId, user);

  const now = new Date();
  const nowMs = now.getTime();

  // High-frequency 5s writes go to Redis GEO + last_seen ZSET without inserting RiderLocation rows
  const pipeline = redis.multi();
  pipeline.geoadd(REDIS_KEYS.RIDER_LOCATIONS_GEO, lng, lat, riderId);
  pipeline.zadd(REDIS_KEYS.RIDER_LAST_SEEN_ZSET, nowMs, riderId);
  await pipeline.exec();

  // Lightweight update of lastLocationAt & isOnline on Rider row
  await prisma.rider.update({
    where: { id: riderId },
    data: {
      isOnline: true,
      lastLocationAt: now,
    },
  });

  // Publish live location + ETA updates to any active order tracking streams for this rider
  const activeAssignments = await prisma.riderAssignment.findMany({
    where: { riderId, status: 'ACTIVE' },
    include: {
      order: {
        include: {
          restaurant: { select: { lat: true, lng: true } },
        },
      },
    },
  });

  await Promise.all(
    activeAssignments.map(async ({ order }) => {
      const etaMinutes = calculateEtaMinutes({
        orderStatus: order.status,
        riderLat: lat,
        riderLng: lng,
        restaurantLat: order.restaurant.lat,
        restaurantLng: order.restaurant.lng,
        deliveryLat: order.deliveryLat,
        deliveryLng: order.deliveryLng,
      });

      await trackingGateway
        .publishTrackingUpdate(order.id, {
          order_id: order.id,
          status: order.status,
          rider: { lat, lng },
          eta_minutes: etaMinutes,
          event_type: 'RIDER_LOCATION_UPDATED',
          updated_at: now.toISOString(),
        })
        .catch(() => {});
    })
  );

  return {
    rider_id: riderId,
    lat,
    lng,
    is_online: true,
    last_location_at: now.toISOString(),
  };
}

export async function getRiderOffers(riderId: string, user: AuthUser) {
  await assertRiderOwnership(riderId, user);

  const now = new Date();
  const pendingOffers = await prisma.dispatchOffer.findMany({
    where: {
      riderId,
      status: 'PENDING',
      expiresAt: { gt: now },
    },
    orderBy: { createdAt: 'desc' },
    select: {
      id: true,
      orderId: true,
    },
  });

  return {
    offers: pendingOffers.map((offer) => ({
      offer_id: offer.id,
      order_id: offer.orderId,
    })),
  };
}
