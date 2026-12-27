import { describe, expect, it } from 'vitest';
import { validateOrderTransition } from '../../src/modules/orders/order.state-machine.js';
import { AppError } from '../../src/utils/errors.js';

describe('Order State Machine', () => {
  it('allows RESTAURANT owner to accept PLACED order when payment SUCCEEDED', () => {
    expect(() =>
      validateOrderTransition({
        currentStatus: 'PLACED',
        targetStatus: 'ACCEPTED',
        paymentStatus: 'SUCCEEDED',
        riderId: null,
        actorRole: 'RESTAURANT',
        isCustomerOwner: false,
        isRestaurantOwner: true,
        isAssignedRider: false,
      })
    ).not.toThrow();
  });

  it('rejects acceptance when payment is PENDING with 409', () => {
    try {
      validateOrderTransition({
        currentStatus: 'PLACED',
        targetStatus: 'ACCEPTED',
        paymentStatus: 'PENDING',
        riderId: null,
        actorRole: 'RESTAURANT',
        isCustomerOwner: false,
        isRestaurantOwner: true,
        isAssignedRider: false,
      });
      expect.fail('Should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).statusCode).toBe(409);
      expect((err as AppError).code).toBe('PAYMENT_NOT_VERIFIED');
    }
  });

  it('rejects illegal state jumps (PLACED -> READY, DELIVERED -> CANCELLED) with 409', () => {
    for (const [from, to] of [
      ['PLACED', 'READY'],
      ['PLACED', 'PICKED_UP'],
      ['ACCEPTED', 'DELIVERED'],
      ['DELIVERED', 'CANCELLED'],
      ['CANCELLED', 'PLACED'],
    ] as const) {
      try {
        validateOrderTransition({
          currentStatus: from,
          targetStatus: to,
          paymentStatus: 'SUCCEEDED',
          riderId: 'rider_1',
          actorRole: 'ADMIN',
          isCustomerOwner: true,
          isRestaurantOwner: true,
          isAssignedRider: true,
        });
        expect.fail(`Should reject ${from} -> ${to}`);
      } catch (err) {
        expect(err).toBeInstanceOf(AppError);
        expect((err as AppError).statusCode).toBe(409);
      }
    }
  });

  it('allows customer to cancel before acceptance, but rejects customer cancellation after ACCEPTED', () => {
    expect(() =>
      validateOrderTransition({
        currentStatus: 'PLACED',
        targetStatus: 'CANCELLED',
        paymentStatus: 'PENDING',
        riderId: null,
        actorRole: 'CUSTOMER',
        isCustomerOwner: true,
        isRestaurantOwner: false,
        isAssignedRider: false,
      })
    ).not.toThrow();

    try {
      validateOrderTransition({
        currentStatus: 'ACCEPTED',
        targetStatus: 'CANCELLED',
        paymentStatus: 'SUCCEEDED',
        riderId: null,
        actorRole: 'CUSTOMER',
        isCustomerOwner: true,
        isRestaurantOwner: false,
        isAssignedRider: false,
      });
      expect.fail('Should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).statusCode).toBe(409);
    }
  });

  it('prevents riders from marking ACCEPTED or READY or PICKED_UP without assignment', () => {
    try {
      validateOrderTransition({
        currentStatus: 'PLACED',
        targetStatus: 'ACCEPTED',
        paymentStatus: 'SUCCEEDED',
        riderId: null,
        actorRole: 'RIDER',
        isCustomerOwner: false,
        isRestaurantOwner: false,
        isAssignedRider: false,
      });
      expect.fail('Should forbid rider accepting order');
    } catch (err) {
      expect((err as AppError).statusCode).toBe(403);
    }

    try {
      validateOrderTransition({
        currentStatus: 'READY',
        targetStatus: 'PICKED_UP',
        paymentStatus: 'SUCCEEDED',
        riderId: null,
        actorRole: 'ADMIN',
        isCustomerOwner: false,
        isRestaurantOwner: false,
        isAssignedRider: false,
      });
      expect.fail('Should reject pickup without assigned rider');
    } catch (err) {
      expect((err as AppError).statusCode).toBe(409);
    }
  });
});
