import { OrderStatus, Prisma, UserRole } from '@prisma/client';
import { prisma } from '../../database/prisma.js';
import { REDIS_KEYS, redis } from '../../database/redis.js';
import { trackingGateway } from '../../gateways/tracking.gateway.js';
import { dispatchQueue, orderEventsQueue } from '../../queues/index.js';
import { AuthUser } from '../../types/index.js';
import { Errors } from '../../utils/errors.js';
import { calculateEtaMinutes } from '../../utils/geo.js';
import { validateOrderTransition } from './order.state-machine.js';
import { CreateOrderInput } from './orders.schema.js';

function serializeOrder(order: {
  id: string;
  customerId: string;
  restaurantId: string;
  riderId: string | null;
  status: OrderStatus;
  total: Prisma.Decimal;
  paymentStatus: string;
  deliveryAddress: string;
  deliveryLat: number;
  deliveryLng: number;
  idempotencyKey: string;
  createdAt: Date;
  updatedAt: Date;
  items?: Array<{
    id: string;
    menuItemId: string | null;
    name: string;
    quantity: number;
    unitPrice: Prisma.Decimal;
    totalPrice: Prisma.Decimal;
  }>;
  statusHistory?: Array<{
    id: string;
    fromStatus: OrderStatus | null;
    toStatus: OrderStatus;
    changedByRole: UserRole | null;
    reason: string | null;
    createdAt: Date;
  }>;
}) {
  return {
    id: order.id,
    status: order.status,
    total: Number(order.total),
    paymentStatus: order.paymentStatus,
    customerId: order.customerId,
    restaurantId: order.restaurantId,
    riderId: order.riderId,
    deliveryAddress: order.deliveryAddress,
    deliveryLat: order.deliveryLat,
    deliveryLng: order.deliveryLng,
    idempotencyKey: order.idempotencyKey,
    items: order.items?.map((item) => ({
      id: item.id,
      menuItemId: item.menuItemId,
      name: item.name,
      quantity: item.quantity,
      unitPrice: Number(item.unitPrice),
      totalPrice: Number(item.totalPrice),
    })),
    statusHistory: order.statusHistory,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
  };
}

export async function createOrder(
  user: AuthUser,
  idempotencyKey: string,
  input: CreateOrderInput
) {
  const customer = await prisma.customer.findUnique({ where: { userId: user.userId } });
  if (!customer) {
    throw Errors.forbidden('Customer profile not found for this account');
  }

  // Fast idempotency check before creating anything
  const existingOrder = await prisma.order.findUnique({
    where: {
      customerId_idempotencyKey: {
        customerId: customer.id,
        idempotencyKey,
      },
    },
    include: { items: true, statusHistory: true },
  });

  if (existingOrder) {
    return { order: serializeOrder(existingOrder), replayed: true };
  }

  // Validate restaurant & menu items availability
  const restaurant = await prisma.restaurant.findUnique({
    where: { id: input.restaurantId },
  });
  if (!restaurant) {
    throw Errors.notFound('Restaurant not found');
  }
  if (!restaurant.isOpen) {
    throw Errors.conflict('RESTAURANT_CLOSED', 'Restaurant is currently closed');
  }

  // Consolidate duplicate menuItemIds in request
  const quantityByItemId = new Map<string, number>();
  for (const item of input.items) {
    quantityByItemId.set(
      item.menuItemId,
      (quantityByItemId.get(item.menuItemId) ?? 0) + item.quantity
    );
  }

  const menuItemIds = Array.from(quantityByItemId.keys());
  const menuItems = await prisma.menuItem.findMany({
    where: {
      id: { in: menuItemIds },
      restaurantId: restaurant.id,
    },
  });

  if (menuItems.length !== menuItemIds.length) {
    throw Errors.badRequest(
      'INVALID_MENU_ITEMS',
      'One or more menu items do not belong to this restaurant'
    );
  }

  let totalDecimal = new Prisma.Decimal(0);
  const orderItemsData = menuItems.map((menuItem) => {
    if (!menuItem.isAvailable) {
      throw Errors.conflict(
        'ITEM_UNAVAILABLE',
        `Menu item "${menuItem.name}" is currently unavailable`
      );
    }
    const qty = quantityByItemId.get(menuItem.id)!;
    const itemTotal = menuItem.price.mul(qty);
    totalDecimal = totalDecimal.add(itemTotal);

    return {
      menuItemId: menuItem.id,
      name: menuItem.name,
      quantity: qty,
      unitPrice: menuItem.price,
      totalPrice: itemTotal,
    };
  });

  try {
    const created = await prisma.$transaction(async (tx) => {
      const order = await tx.order.create({
        data: {
          customerId: customer.id,
          restaurantId: restaurant.id,
          status: 'PLACED',
          total: totalDecimal,
          paymentStatus: 'PENDING',
          deliveryAddress: input.deliveryAddress,
          deliveryLat: input.deliveryLat,
          deliveryLng: input.deliveryLng,
          idempotencyKey,
          items: {
            create: orderItemsData,
          },
          payments: {
            create: {
              amount: totalDecimal,
              status: 'PENDING',
            },
          },
          statusHistory: {
            create: {
              fromStatus: null,
              toStatus: 'PLACED',
              changedByUserId: user.userId,
              changedByRole: user.role,
              reason: 'Order placed by customer',
            },
          },
        },
        include: { items: true, statusHistory: true },
      });

      return order;
    });

    await orderEventsQueue
      .add('order-placed', {
        eventType: 'ORDER_PLACED',
        orderId: created.id,
        userId: user.userId,
        payload: {
          restaurantId: restaurant.id,
          total: Number(created.total),
        },
      })
      .catch(() => {});

    return { order: serializeOrder(created), replayed: false };
  } catch (err) {
    // Handle concurrent duplicate request hitting unique constraint (customerId, idempotencyKey)
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      const replay = await prisma.order.findUnique({
        where: {
          customerId_idempotencyKey: {
            customerId: customer.id,
            idempotencyKey,
          },
        },
        include: { items: true, statusHistory: true },
      });
      if (replay) {
        return { order: serializeOrder(replay), replayed: true };
      }
    }
    throw err;
  }
}

export async function getOrderById(orderId: string, user: AuthUser) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      items: true,
      statusHistory: { orderBy: { createdAt: 'asc' } },
      customer: { select: { userId: true } },
      restaurant: { select: { userId: true, name: true, lat: true, lng: true } },
      rider: { select: { userId: true } },
    },
  });

  if (!order) {
    throw Errors.notFound('Order not found');
  }

  const isAuthorized =
    user.role === 'ADMIN' ||
    (user.role === 'CUSTOMER' && order.customer.userId === user.userId) ||
    (user.role === 'RESTAURANT' && order.restaurant.userId === user.userId) ||
    (user.role === 'RIDER' && order.rider?.userId === user.userId);

  if (!isAuthorized) {
    throw Errors.forbidden('You are not authorized to view this order');
  }

  return serializeOrder(order);
}

export async function transitionOrderStatus(
  orderId: string,
  targetStatus: OrderStatus,
  user: AuthUser,
  reason?: string
) {
  const updated = await prisma.$transaction(async (tx) => {
    // Lock order row to prevent concurrent invalid transitions
    const lockedRows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM "Order" WHERE id = ${orderId} FOR UPDATE
    `;
    if (lockedRows.length === 0) {
      throw Errors.notFound('Order not found');
    }

    const order = await tx.order.findUniqueOrThrow({
      where: { id: orderId },
      include: {
        customer: { select: { id: true, userId: true } },
        restaurant: { select: { id: true, userId: true, lat: true, lng: true } },
        rider: { select: { id: true, userId: true } },
      },
    });

    validateOrderTransition({
      currentStatus: order.status,
      targetStatus,
      paymentStatus: order.paymentStatus,
      riderId: order.riderId,
      actorRole: user.role,
      isCustomerOwner: order.customer.userId === user.userId,
      isRestaurantOwner: order.restaurant.userId === user.userId,
      isAssignedRider: order.rider?.userId === user.userId,
    });

    // If order is completed or cancelled, release rider capacity atomically
    if ((targetStatus === 'DELIVERED' || targetStatus === 'CANCELLED') && order.riderId) {
      await tx.$executeRaw`
        SELECT id FROM "Rider" WHERE id = ${order.riderId} FOR UPDATE
      `;

      const assignmentStatus = targetStatus === 'DELIVERED' ? 'COMPLETED' : 'CANCELLED';
      const activeAssignments = await tx.riderAssignment.updateMany({
        where: {
          orderId: order.id,
          riderId: order.riderId,
          status: 'ACTIVE',
        },
        data: {
          status: assignmentStatus,
          completedAt: new Date(),
        },
      });

      if (activeAssignments.count > 0) {
        await tx.$executeRaw`
          UPDATE "Rider"
          SET "activeOrders" = GREATEST("activeOrders" - 1, 0),
              "updatedAt" = NOW()
          WHERE id = ${order.riderId}
        `;
      }
    }

    if (targetStatus === 'CANCELLED') {
      await tx.dispatchOffer.updateMany({
        where: { orderId: order.id, status: 'PENDING' },
        data: { status: 'INVALIDATED', respondedAt: new Date() },
      });
    }

    const updatedOrder = await tx.order.update({
      where: { id: order.id },
      data: { status: targetStatus },
      include: {
        items: true,
        statusHistory: { orderBy: { createdAt: 'asc' } },
      },
    });

    await tx.orderStatusHistory.create({
      data: {
        orderId: order.id,
        fromStatus: order.status,
        toStatus: targetStatus,
        changedByUserId: user.userId,
        changedByRole: user.role,
        reason: reason ?? `Transitioned to ${targetStatus}`,
      },
    });

    return {
      updatedOrder,
      restaurantLat: order.restaurant.lat,
      restaurantLng: order.restaurant.lng,
      customerUserId: order.customer.userId,
    };
  });

  // Fetch updated statusHistory including the newly created record
  const fullOrder = await prisma.order.findUniqueOrThrow({
    where: { id: orderId },
    include: {
      items: true,
      statusHistory: { orderBy: { createdAt: 'asc' } },
    },
  });

  // Async dispatch trigger when order becomes READY (never execute dispatch inside HTTP request)
  if (targetStatus === 'READY') {
    await dispatchQueue.add(
      'dispatch-order',
      { orderId, attempt: 1 },
      { jobId: `dispatch-${orderId}-1` }
    );
  }

  // Publish SSE tracking event
  let riderCoords: { lat: number; lng: number } | null = null;
  if (fullOrder.riderId) {
    const pos = await redis.geopos(REDIS_KEYS.RIDER_LOCATIONS_GEO, fullOrder.riderId);
    const coord = pos?.[0];
    if (coord && coord[0] && coord[1]) {
      riderCoords = { lat: Number(coord[1]), lng: Number(coord[0]) };
    }
  }

  const etaMinutes = calculateEtaMinutes({
    orderStatus: fullOrder.status,
    riderLat: riderCoords?.lat ?? null,
    riderLng: riderCoords?.lng ?? null,
    restaurantLat: updated.restaurantLat,
    restaurantLng: updated.restaurantLng,
    deliveryLat: fullOrder.deliveryLat,
    deliveryLng: fullOrder.deliveryLng,
  });

  await trackingGateway
    .publishTrackingUpdate(orderId, {
      order_id: orderId,
      status: fullOrder.status,
      rider: riderCoords,
      eta_minutes: etaMinutes,
      event_type: 'ORDER_STATUS_CHANGED',
      updated_at: new Date().toISOString(),
    })
    .catch(() => {});

  await orderEventsQueue
    .add('order-status-changed', {
      eventType: 'ORDER_STATUS_CHANGED',
      orderId,
      userId: updated.customerUserId,
      payload: { status: targetStatus },
    })
    .catch(() => {});

  return serializeOrder(fullOrder);
}
