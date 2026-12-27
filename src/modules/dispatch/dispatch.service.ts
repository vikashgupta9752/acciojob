import { Prisma } from '@prisma/client';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { prisma } from '../../database/prisma.js';
import { REDIS_KEYS, redis } from '../../database/redis.js';
import { trackingGateway } from '../../gateways/tracking.gateway.js';
import { dispatchQueue, offerExpiryQueue, orderEventsQueue } from '../../queues/index.js';
import { AuthUser } from '../../types/index.js';
import { Errors } from '../../utils/errors.js';
import { calculateEtaMinutes } from '../../utils/geo.js';

/**
 * Queries Redis GEO for nearest riders around the restaurant and filters out
 * offline riders (> 60s since last location update) using Redis ZSET timestamps.
 */
async function findNearbyOnlineRiders(
  lat: number,
  lng: number,
  radiusKm: number
): Promise<Array<{ riderId: string; distanceKm: number }>> {
  const rawResults = (await redis.geosearch(
    REDIS_KEYS.RIDER_LOCATIONS_GEO,
    'FROMLONLAT',
    lng,
    lat,
    'BYRADIUS',
    radiusKm,
    'km',
    'ASC',
    'WITHDIST',
    'COUNT',
    100
  )) as Array<[string, string]>;

  if (!rawResults || rawResults.length === 0) {
    return [];
  }

  const pipeline = redis.pipeline();
  for (const [riderId] of rawResults) {
    pipeline.zscore(REDIS_KEYS.RIDER_LAST_SEEN_ZSET, riderId);
  }
  const scores = await pipeline.exec();
  const cutoffMs = Date.now() - env.RIDER_OFFLINE_THRESHOLD_MS;

  const onlineCandidates: Array<{ riderId: string; distanceKm: number }> = [];
  for (let i = 0; i < rawResults.length; i++) {
    const entry = rawResults[i]!;
    const scoreEntry = scores?.[i];
    const lastSeenMs = scoreEntry && !scoreEntry[0] && scoreEntry[1] ? Number(scoreEntry[1]) : 0;

    if (lastSeenMs >= cutoffMs) {
      onlineCandidates.push({
        riderId: entry[0],
        distanceKm: Number(entry[1]),
      });
    }
  }

  return onlineCandidates;
}

/**
 * Core async dispatch logic executed ONLY inside BullMQ workers.
 * Uses PostgreSQL row-level locks (FOR UPDATE) to prevent double offers,
 * double assignments, and rider capacity overflows under concurrent workers.
 */
export async function processDispatchOrder(orderId: string, attempt = 1): Promise<{
  dispatched: boolean;
  offerId?: string;
  riderId?: string;
  reason?: string;
}> {
  const orderPrecheck = await prisma.order.findUnique({
    where: { id: orderId },
    include: { restaurant: { select: { lat: true, lng: true } } },
  });

  if (!orderPrecheck) {
    return { dispatched: false, reason: 'ORDER_NOT_FOUND' };
  }
  if (orderPrecheck.status !== 'READY' || orderPrecheck.riderId !== null) {
    return { dispatched: false, reason: 'ORDER_NOT_ELIGIBLE' };
  }

  const candidates = await findNearbyOnlineRiders(
    orderPrecheck.restaurant.lat,
    orderPrecheck.restaurant.lng,
    env.DISPATCH_SEARCH_RADIUS_KM
  );

  // Exclude riders who already rejected or timed out during the initial sweep
  const priorOffers = await prisma.dispatchOffer.findMany({
    where: { orderId },
    select: { riderId: true, status: true },
  });

  const excludedRiders = new Set<string>();
  for (const offer of priorOffers) {
    if (offer.status === 'PENDING' || offer.status === 'REJECTED') {
      excludedRiders.add(offer.riderId);
    } else if (offer.status === 'EXPIRED' && attempt === 1) {
      excludedRiders.add(offer.riderId);
    }
  }

  const eligibleCandidates = candidates.filter((c) => !excludedRiders.has(c.riderId));

  for (const candidate of eligibleCandidates) {
    const offerResult = await prisma.$transaction(async (tx) => {
      // Lock order first (consistent lock hierarchy: Order -> Rider -> DispatchOffer)
      const lockedOrder = await tx.$queryRaw<
        Array<{ id: string; status: string; riderId: string | null }>
      >`
        SELECT id, status, "riderId" FROM "Order" WHERE id = ${orderId} FOR UPDATE
      `;

      const orderRow = lockedOrder[0];
      if (!orderRow || orderRow.status !== 'READY' || orderRow.riderId !== null) {
        return { stop: true as const, reason: 'ORDER_NOT_ELIGIBLE' };
      }

      const now = new Date();
      // Check if another worker already created a live pending offer for this order
      const activeOfferForOrder = await tx.dispatchOffer.findFirst({
        where: {
          orderId,
          status: 'PENDING',
          expiresAt: { gt: now },
        },
      });
      if (activeOfferForOrder) {
        return { stop: true as const, reason: 'ACTIVE_OFFER_EXISTS' };
      }

      // Lock candidate rider row to atomically verify capacity & active pending offers
      const lockedRider = await tx.$queryRaw<
        Array<{
          id: string;
          isOnline: boolean;
          capacity: number;
          activeOrders: number;
          lastLocationAt: Date | null;
        }>
      >`
        SELECT id, "isOnline", capacity, "activeOrders", "lastLocationAt"
        FROM "Rider"
        WHERE id = ${candidate.riderId}
        FOR UPDATE
      `;

      const riderRow = lockedRider[0];
      const cutoff = new Date(Date.now() - env.RIDER_OFFLINE_THRESHOLD_MS);
      if (
        !riderRow ||
        !riderRow.isOnline ||
        !riderRow.lastLocationAt ||
        riderRow.lastLocationAt < cutoff
      ) {
        return { stop: false as const, reason: 'RIDER_OFFLINE' };
      }

      // Count non-expired PENDING offers for this rider so offers never exceed remaining capacity
      const pendingOffersCount = await tx.dispatchOffer.count({
        where: {
          riderId: riderRow.id,
          status: 'PENDING',
          expiresAt: { gt: now },
        },
      });

      if (riderRow.activeOrders + pendingOffersCount >= riderRow.capacity) {
        return { stop: false as const, reason: 'RIDER_AT_CAPACITY' };
      }

      const expiresAt = new Date(Date.now() + env.OFFER_TTL_MS);
      const offer = await tx.dispatchOffer.create({
        data: {
          orderId,
          riderId: riderRow.id,
          status: 'PENDING',
          expiresAt,
        },
      });

      return { stop: true as const, offer, riderId: riderRow.id };
    });

    if ('offer' in offerResult && offerResult.offer) {
      await offerExpiryQueue.add(
        'expire-offer',
        { offerId: offerResult.offer.id, orderId },
        {
          delay: env.OFFER_TTL_MS,
          jobId: `expire-${offerResult.offer.id}`,
        }
      );

      logger.info(
        {
          orderId,
          offerId: offerResult.offer.id,
          riderId: offerResult.riderId,
          distanceKm: candidate.distanceKm,
        },
        'Created dispatch offer for nearest available rider'
      );

      return {
        dispatched: true,
        offerId: offerResult.offer.id,
        riderId: offerResult.riderId,
      };
    }

    if (offerResult.stop) {
      return { dispatched: false, reason: offerResult.reason };
    }
  }

  // No rider available right now -> retry with backoff
  if (attempt < env.DISPATCH_MAX_RETRIES) {
    const delay = env.DISPATCH_RETRY_BACKOFF_MS * attempt;
    await dispatchQueue.add(
      'dispatch-order',
      { orderId, attempt: attempt + 1 },
      {
        delay,
        jobId: `dispatch-${orderId}-retry-${attempt + 1}-${Date.now()}`,
      }
    );
    logger.info({ orderId, attempt, retryInMs: delay }, 'No riders available, scheduled retry');
  }

  return { dispatched: false, reason: 'NO_ELIGIBLE_RIDERS' };
}

/**
 * Handles 30-second offer timeout via BullMQ delayed job.
 * Marks offer EXPIRED if still PENDING and immediately dispatches next candidate.
 */
export async function processOfferExpiry(offerId: string, orderId: string): Promise<boolean> {
  const expired = await prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string; status: string }>>`
      SELECT id, status FROM "DispatchOffer" WHERE id = ${offerId} FOR UPDATE
    `;
    const row = locked[0];
    if (!row || row.status !== 'PENDING') {
      return false;
    }

    await tx.dispatchOffer.update({
      where: { id: offerId },
      data: {
        status: 'EXPIRED',
        respondedAt: new Date(),
      },
    });
    return true;
  });

  if (expired) {
    logger.info({ offerId, orderId }, 'Dispatch offer expired, trying next rider');
    await dispatchQueue.add(
      'dispatch-order',
      { orderId, attempt: 1 },
      { jobId: `dispatch-${orderId}-after-${offerId}` }
    );
  }

  return expired;
}

/**
 * Atomically accepts a pending dispatch offer for a rider.
 * Enforces ownership, 30s expiry deadline, rider capacity, and single assignment per order.
 */
export async function acceptDispatchOffer(
  riderId: string,
  offerId: string,
  user: AuthUser
) {
  const precheckOffer = await prisma.dispatchOffer.findUnique({
    where: { id: offerId },
    include: { rider: { select: { userId: true } } },
  });

  if (!precheckOffer) {
    throw Errors.notFound('Dispatch offer not found');
  }
  if (precheckOffer.riderId !== riderId) {
    throw Errors.forbidden('This dispatch offer belongs to another rider');
  }
  if (user.role !== 'ADMIN' && precheckOffer.rider.userId !== user.userId) {
    throw Errors.forbidden('You are not authorized to accept offers for this rider');
  }

  const orderId = precheckOffer.orderId;

  let txResult: {
    offerId: string;
    orderId: string;
    riderId: string;
    orderStatus: string;
    restaurantLat: number;
    restaurantLng: number;
    deliveryLat: number;
    deliveryLng: number;
    customerUserId: string;
  };

  try {
    txResult = await prisma.$transaction(async (tx) => {
      // Lock in deterministic order: Order -> Rider -> DispatchOffer
      const lockedOrders = await tx.$queryRaw<
        Array<{ id: string; status: string; riderId: string | null }>
      >`
        SELECT id, status, "riderId" FROM "Order" WHERE id = ${orderId} FOR UPDATE
      `;
      const orderRow = lockedOrders[0];
      if (!orderRow) {
        throw Errors.notFound('Order not found');
      }

      const lockedRiders = await tx.$queryRaw<
        Array<{ id: string; capacity: number; activeOrders: number }>
      >`
        SELECT id, capacity, "activeOrders" FROM "Rider" WHERE id = ${riderId} FOR UPDATE
      `;
      const riderRow = lockedRiders[0];
      if (!riderRow) {
        throw Errors.notFound('Rider not found');
      }

      const lockedOffers = await tx.$queryRaw<
        Array<{ id: string; orderId: string; riderId: string; status: string; expiresAt: Date }>
      >`
        SELECT id, "orderId", "riderId", status, "expiresAt"
        FROM "DispatchOffer"
        WHERE id = ${offerId}
        FOR UPDATE
      `;
      const offerRow = lockedOffers[0];
      if (!offerRow) {
        throw Errors.notFound('Dispatch offer not found');
      }

      if (offerRow.riderId !== riderId) {
        throw Errors.forbidden('This dispatch offer belongs to another rider');
      }

      if (offerRow.status === 'EXPIRED' || offerRow.expiresAt.getTime() <= Date.now()) {
        throw Errors.conflict(
          'OFFER_EXPIRED',
          'Dispatch offer has expired after the 30-second acceptance window'
        );
      }

      if (offerRow.status !== 'PENDING') {
        throw Errors.conflict(
          'OFFER_NO_LONGER_PENDING',
          `Dispatch offer is already ${offerRow.status}`
        );
      }

      if (orderRow.status !== 'READY' || orderRow.riderId !== null) {
        throw Errors.conflict(
          'ORDER_NOT_AVAILABLE',
          'Order is no longer available for assignment'
        );
      }

      if (riderRow.activeOrders >= riderRow.capacity) {
        throw Errors.conflict('RIDER_AT_CAPACITY', 'Rider has reached maximum order capacity');
      }

      // Atomic conditional rider capacity reservation
      const riderUpdatedCount = await tx.$executeRaw`
        UPDATE "Rider"
        SET "activeOrders" = "activeOrders" + 1,
            "updatedAt" = NOW()
        WHERE id = ${riderId} AND "activeOrders" < capacity
      `;
      if (riderUpdatedCount !== 1) {
        throw Errors.conflict('RIDER_AT_CAPACITY', 'Rider capacity reservation failed');
      }

      // Atomic conditional order assignment
      const orderUpdatedCount = await tx.$executeRaw`
        UPDATE "Order"
        SET "riderId" = ${riderId},
            "updatedAt" = NOW()
        WHERE id = ${orderId} AND "riderId" IS NULL AND status = 'READY'
      `;
      if (orderUpdatedCount !== 1) {
        throw Errors.conflict('ORDER_ALREADY_ASSIGNED', 'Order has already been assigned');
      }

      // Protected by PostgreSQL partial unique index on ("orderId") WHERE status = 'ACTIVE'
      await tx.riderAssignment.create({
        data: {
          orderId,
          riderId,
          status: 'ACTIVE',
        },
      });

      const now = new Date();
      await tx.dispatchOffer.update({
        where: { id: offerId },
        data: {
          status: 'ACCEPTED',
          respondedAt: now,
        },
      });

      // Invalidate all competing offers for this order
      await tx.dispatchOffer.updateMany({
        where: {
          orderId,
          id: { not: offerId },
          status: 'PENDING',
        },
        data: {
          status: 'INVALIDATED',
          respondedAt: now,
        },
      });

      const fullOrder = await tx.order.findUniqueOrThrow({
        where: { id: orderId },
        include: {
          restaurant: { select: { lat: true, lng: true } },
          customer: { select: { userId: true } },
        },
      });

      await tx.notification.create({
        data: {
          userId: fullOrder.customer.userId,
          type: 'RIDER_ASSIGNED',
          title: 'Rider Assigned',
          message: `A rider has accepted your order ${orderId} and is heading to the restaurant.`,
          metadata: { orderId, riderId },
        },
      });

      return {
        offerId,
        orderId,
        riderId,
        orderStatus: fullOrder.status,
        restaurantLat: fullOrder.restaurant.lat,
        restaurantLng: fullOrder.restaurant.lng,
        deliveryLat: fullOrder.deliveryLat,
        deliveryLng: fullOrder.deliveryLng,
        customerUserId: fullOrder.customer.userId,
      };
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      throw Errors.conflict(
        'ORDER_ALREADY_ASSIGNED',
        'Order already has an active rider assignment'
      );
    }
    throw err;
  }

  // Publish live tracking & queue event
  const pos = await redis.geopos(REDIS_KEYS.RIDER_LOCATIONS_GEO, riderId);
  const coord = pos?.[0];
  const riderCoords =
    coord && coord[0] && coord[1]
      ? { lat: Number(coord[1]), lng: Number(coord[0]) }
      : null;

  const etaMinutes = calculateEtaMinutes({
    orderStatus: txResult.orderStatus,
    riderLat: riderCoords?.lat ?? null,
    riderLng: riderCoords?.lng ?? null,
    restaurantLat: txResult.restaurantLat,
    restaurantLng: txResult.restaurantLng,
    deliveryLat: txResult.deliveryLat,
    deliveryLng: txResult.deliveryLng,
  });

  await trackingGateway
    .publishTrackingUpdate(orderId, {
      order_id: orderId,
      status: txResult.orderStatus,
      rider: riderCoords,
      eta_minutes: etaMinutes,
      event_type: 'RIDER_ASSIGNED',
      updated_at: new Date().toISOString(),
    })
    .catch(() => {});

  await orderEventsQueue
    .add('rider-assigned', {
      eventType: 'RIDER_ASSIGNED',
      orderId,
      userId: txResult.customerUserId,
      payload: { riderId, offerId },
    })
    .catch(() => {});

  return {
    success: true,
    offer_id: txResult.offerId,
    order_id: txResult.orderId,
    rider_id: txResult.riderId,
    status: 'ACCEPTED',
  };
}

export async function rejectDispatchOffer(
  riderId: string,
  offerId: string,
  user: AuthUser
) {
  const offer = await prisma.dispatchOffer.findUnique({
    where: { id: offerId },
    include: { rider: { select: { userId: true } } },
  });
  if (!offer) throw Errors.notFound('Dispatch offer not found');
  if (offer.riderId !== riderId) {
    throw Errors.forbidden('This dispatch offer belongs to another rider');
  }
  if (user.role !== 'ADMIN' && offer.rider.userId !== user.userId) {
    throw Errors.forbidden('You are not authorized to reject offers for this rider');
  }

  const updated = await prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string; status: string }>>`
      SELECT id, status FROM "DispatchOffer" WHERE id = ${offerId} FOR UPDATE
    `;
    const row = locked[0];
    if (!row || row.status !== 'PENDING') {
      throw Errors.conflict('OFFER_NO_LONGER_PENDING', 'Offer is no longer pending');
    }

    return tx.dispatchOffer.update({
      where: { id: offerId },
      data: {
        status: 'REJECTED',
        respondedAt: new Date(),
      },
    });
  });

  await dispatchQueue.add(
    'dispatch-order',
    { orderId: updated.orderId, attempt: 1 },
    { jobId: `dispatch-${updated.orderId}-rejected-${offerId}` }
  );

  return {
    success: true,
    offer_id: updated.id,
    order_id: updated.orderId,
    status: 'REJECTED',
  };
}
