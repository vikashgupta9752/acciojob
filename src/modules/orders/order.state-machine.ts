import { OrderStatus, PaymentStatus, UserRole } from '@prisma/client';
import { Errors } from '../../utils/errors.js';

export const ALLOWED_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

export interface TransitionContext {
  currentStatus: OrderStatus;
  targetStatus: OrderStatus;
  paymentStatus: PaymentStatus;
  riderId: string | null;
  actorRole: UserRole;
  isCustomerOwner: boolean;
  isRestaurantOwner: boolean;
  isAssignedRider: boolean;
}

/**
 * Centralized Order State Machine validator.
 * Enforces legal state transitions, role permissions, resource ownership,
 * payment verification before acceptance, and rider assignment before pickup/delivery.
 */
export function validateOrderTransition(ctx: TransitionContext): void {
  const {
    currentStatus,
    targetStatus,
    paymentStatus,
    riderId,
    actorRole,
    isCustomerOwner,
    isRestaurantOwner,
    isAssignedRider,
  } = ctx;

  if (currentStatus === targetStatus) {
    throw Errors.conflict(
      'ILLEGAL_STATE_TRANSITION',
      `Order is already in status ${currentStatus}`
    );
  }

  const allowedNext = ALLOWED_TRANSITIONS[currentStatus] ?? [];
  if (!allowedNext.includes(targetStatus)) {
    throw Errors.conflict(
      'ILLEGAL_STATE_TRANSITION',
      `Cannot transition order from ${currentStatus} to ${targetStatus}`
    );
  }

  if (targetStatus === 'ACCEPTED') {
    if (actorRole !== 'ADMIN' && !(actorRole === 'RESTAURANT' && isRestaurantOwner)) {
      throw Errors.forbidden('Only the restaurant owner or admin can accept an order');
    }
    if (paymentStatus !== 'SUCCEEDED') {
      throw Errors.conflict(
        'PAYMENT_NOT_VERIFIED',
        'Order cannot be accepted until payment has been successfully verified'
      );
    }
    return;
  }

  if (targetStatus === 'READY') {
    if (actorRole !== 'ADMIN' && !(actorRole === 'RESTAURANT' && isRestaurantOwner)) {
      throw Errors.forbidden('Only the restaurant owner or admin can mark an order as READY');
    }
    return;
  }

  if (targetStatus === 'PICKED_UP') {
    if (actorRole !== 'ADMIN' && !(actorRole === 'RIDER' && isAssignedRider)) {
      throw Errors.forbidden('Only the assigned rider or admin can mark an order as PICKED_UP');
    }
    if (!riderId) {
      throw Errors.conflict(
        'RIDER_NOT_ASSIGNED',
        'Order cannot be picked up before a rider is assigned'
      );
    }
    return;
  }

  if (targetStatus === 'DELIVERED') {
    if (actorRole !== 'ADMIN' && !(actorRole === 'RIDER' && isAssignedRider)) {
      throw Errors.forbidden('Only the assigned rider or admin can mark an order as DELIVERED');
    }
    if (!riderId) {
      throw Errors.conflict(
        'RIDER_NOT_ASSIGNED',
        'Order cannot be delivered without an assigned rider'
      );
    }
    return;
  }

  if (targetStatus === 'CANCELLED') {
    if (currentStatus === 'PLACED') {
      const canCancelPlaced =
        actorRole === 'ADMIN' ||
        (actorRole === 'CUSTOMER' && isCustomerOwner) ||
        (actorRole === 'RESTAURANT' && isRestaurantOwner);

      if (!canCancelPlaced) {
        throw Errors.forbidden(
          'Only the customer, restaurant owner, or admin can cancel an order before acceptance'
        );
      }
      return;
    }

    // After restaurant acceptance (ACCEPTED / READY), only ADMIN can cancel
    if (actorRole !== 'ADMIN') {
      if (actorRole === 'CUSTOMER') {
        throw Errors.conflict(
          'CANCELLATION_NOT_ALLOWED',
          'Customers can only cancel an order before restaurant acceptance'
        );
      }
      throw Errors.forbidden('Only an admin can cancel an order after restaurant acceptance');
    }
  }
}
