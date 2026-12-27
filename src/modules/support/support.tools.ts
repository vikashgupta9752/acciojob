import { DelayReason } from '@prisma/client';
import { prisma } from '../../database/prisma.js';
import { REDIS_KEYS, redis } from '../../database/redis.js';
import { calculateDistanceKm, calculateEtaMinutes } from '../../utils/geo.js';

export async function getOrderStatus(orderId: string) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      restaurant: { select: { id: true, name: true, lat: true, lng: true } },
      items: { select: { name: true, quantity: true, totalPrice: true } },
    },
  });

  if (!order) return null;

  return {
    orderId: order.id,
    status: order.status,
    paymentStatus: order.paymentStatus,
    total: Number(order.total),
    restaurantName: order.restaurant.name,
    riderId: order.riderId,
    createdAt: order.createdAt.toISOString(),
    updatedAt: order.updatedAt.toISOString(),
    items: order.items.map((i) => ({
      name: i.name,
      quantity: i.quantity,
      totalPrice: Number(i.totalPrice),
    })),
  };
}

export async function getRiderLocation(orderId: string) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      restaurant: { select: { lat: true, lng: true } },
      rider: { select: { id: true, isOnline: true, lastLocationAt: true } },
    },
  });

  if (!order) return null;
  if (!order.riderId || !order.rider) {
    return { assigned: false, riderId: null, lat: null, lng: null, distanceKm: null };
  }

  const pos = await redis.geopos(REDIS_KEYS.RIDER_LOCATIONS_GEO, order.riderId);
  const coord = pos?.[0];
  if (!coord || !coord[0] || !coord[1]) {
    return {
      assigned: true,
      riderId: order.riderId,
      lat: null,
      lng: null,
      distanceKm: null,
      isOnline: order.rider.isOnline,
    };
  }

  const riderLat = Number(coord[1]);
  const riderLng = Number(coord[0]);

  const targetLat = order.status === 'PICKED_UP' ? order.deliveryLat : order.restaurant.lat;
  const targetLng = order.status === 'PICKED_UP' ? order.deliveryLng : order.restaurant.lng;
  const distanceKm = Number(
    calculateDistanceKm(riderLat, riderLng, targetLat, targetLng).toFixed(2)
  );

  return {
    assigned: true,
    riderId: order.riderId,
    lat: riderLat,
    lng: riderLng,
    distanceToCustomerKm: Number(
      calculateDistanceKm(riderLat, riderLng, order.deliveryLat, order.deliveryLng).toFixed(2)
    ),
    distanceToCurrentStopKm: distanceKm,
    isOnline: order.rider.isOnline,
  };
}

export async function getOrderTimeline(orderId: string) {
  const history = await prisma.orderStatusHistory.findMany({
    where: { orderId },
    orderBy: { createdAt: 'asc' },
  });

  return history.map((entry) => ({
    fromStatus: entry.fromStatus,
    toStatus: entry.toStatus,
    changedByRole: entry.changedByRole,
    reason: entry.reason,
    timestamp: entry.createdAt.toISOString(),
  }));
}

export async function calculateDeliveryETA(orderId: string) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { restaurant: { select: { lat: true, lng: true } } },
  });
  if (!order) return null;

  let riderLat: number | null = null;
  let riderLng: number | null = null;

  if (order.riderId) {
    const pos = await redis.geopos(REDIS_KEYS.RIDER_LOCATIONS_GEO, order.riderId);
    const coord = pos?.[0];
    if (coord && coord[0] && coord[1]) {
      riderLat = Number(coord[1]);
      riderLng = Number(coord[0]);
    }
  }

  const etaMinutes = calculateEtaMinutes({
    orderStatus: order.status,
    riderLat,
    riderLng,
    restaurantLat: order.restaurant.lat,
    restaurantLng: order.restaurant.lng,
    deliveryLat: order.deliveryLat,
    deliveryLng: order.deliveryLng,
  });

  return {
    orderId: order.id,
    status: order.status,
    etaMinutes,
  };
}

export async function classifyDelayReason(orderId: string): Promise<{
  reason: DelayReason;
  confidence: number;
  summary: string;
}> {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      dispatchOffers: true,
      rider: true,
    },
  });

  if (!order) {
    return {
      reason: 'UNKNOWN',
      confidence: 1.0,
      summary: 'Order record was not found.',
    };
  }

  const nowMs = Date.now();
  const ageMinutes = (nowMs - order.createdAt.getTime()) / 60000;
  const sinceUpdateMinutes = (nowMs - order.updatedAt.getTime()) / 60000;

  let reason: DelayReason = 'UNKNOWN';
  let confidence = 0.7;
  let summary = 'Order is progressing normally.';

  if (order.status === 'PLACED' || order.status === 'ACCEPTED') {
    if (sinceUpdateMinutes > 12) {
      reason = 'RESTAURANT_PREPARATION_DELAY';
      confidence = 0.9;
      summary = `Order has remained in ${order.status} for ${Math.round(sinceUpdateMinutes)} minutes at the restaurant.`;
    }
  } else if (order.status === 'READY' && !order.riderId) {
    const expiredOrRejected = order.dispatchOffers.filter(
      (o) => o.status === 'EXPIRED' || o.status === 'REJECTED'
    ).length;
    const onlineRidersCount = await prisma.rider.count({
      where: { isOnline: true },
    });

    if (onlineRidersCount === 0 || order.dispatchOffers.length === 0) {
      reason = 'RIDER_UNAVAILABLE';
      confidence = 0.92;
      summary = 'No online riders with available capacity are currently nearby.';
    } else if (expiredOrRejected >= 2) {
      reason = 'HIGH_DEMAND';
      confidence = 0.88;
      summary = `${expiredOrRejected} dispatch offers timed out or were rejected due to high demand.`;
    } else {
      reason = 'RIDER_UNAVAILABLE';
      confidence = 0.8;
      summary = 'Waiting for an available rider to accept the dispatch offer.';
    }
  } else if (order.status === 'PICKED_UP') {
    if (sinceUpdateMinutes > 20 || ageMinutes > 45) {
      reason = 'TRAFFIC_DELAY';
      confidence = 0.82;
      summary = 'Order is in transit longer than typical travel duration, likely due to traffic.';
    } else {
      summary = 'Rider is currently in transit toward the delivery location.';
    }
  }

  await prisma.delayClassification.create({
    data: {
      orderId: order.id,
      reason,
      confidence,
      summary,
    },
  });

  return { reason, confidence, summary };
}
