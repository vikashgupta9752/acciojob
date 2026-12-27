import { NextFunction, Response } from 'express';
import { prisma } from '../../database/prisma.js';
import { REDIS_KEYS, redis } from '../../database/redis.js';
import { trackingGateway } from '../../gateways/tracking.gateway.js';
import { AuthenticatedRequest } from '../../types/index.js';
import { Errors } from '../../utils/errors.js';
import { calculateEtaMinutes } from '../../utils/geo.js';

export async function streamOrderTracking(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const orderId = String(req.params.id);
    const user = req.user!;

    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: {
        customer: { select: { userId: true } },
        restaurant: { select: { lat: true, lng: true } },
      },
    });

    if (!order) {
      throw Errors.notFound('Order not found');
    }

    const isAllowed =
      user.role === 'ADMIN' ||
      (user.role === 'CUSTOMER' && order.customer.userId === user.userId);

    if (!isAllowed) {
      throw Errors.forbidden('Only the order customer or admin can subscribe to live tracking');
    }

    let riderCoords: { lat: number; lng: number } | null = null;
    if (order.riderId) {
      const pos = await redis.geopos(REDIS_KEYS.RIDER_LOCATIONS_GEO, order.riderId);
      const coord = pos?.[0];
      if (coord && coord[0] && coord[1]) {
        riderCoords = { lat: Number(coord[1]), lng: Number(coord[0]) };
      }
    }

    const etaMinutes = calculateEtaMinutes({
      orderStatus: order.status,
      riderLat: riderCoords?.lat ?? null,
      riderLng: riderCoords?.lng ?? null,
      restaurantLat: order.restaurant.lat,
      restaurantLng: order.restaurant.lng,
      deliveryLat: order.deliveryLat,
      deliveryLng: order.deliveryLng,
    });

    const cleanup = await trackingGateway.addClient(orderId, res, {
      order_id: order.id,
      status: order.status,
      rider: riderCoords,
      eta_minutes: etaMinutes,
      event_type: 'CONNECTED',
      updated_at: new Date().toISOString(),
    });

    let cleaned = false;
    const handleDisconnect = async () => {
      if (cleaned) return;
      cleaned = true;
      await cleanup();
    };

    req.on('close', () => {
      void handleDisconnect();
    });
    res.on('close', () => {
      void handleDisconnect();
    });
  } catch (err) {
    next(err);
  }
}
