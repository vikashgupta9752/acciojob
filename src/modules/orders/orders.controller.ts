import { NextFunction, Response } from 'express';
import { AuthenticatedRequest } from '../../types/index.js';
import { Errors } from '../../utils/errors.js';
import * as ordersService from './orders.service.js';

export async function createOrder(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const idempotencyKey = req.header('Idempotency-Key')?.trim();
    if (!idempotencyKey) {
      throw Errors.badRequest(
        'MISSING_IDEMPOTENCY_KEY',
        'Idempotency-Key header is required'
      );
    }

    const { order, replayed } = await ordersService.createOrder(
      req.user!,
      idempotencyKey,
      req.body
    );

    res.status(replayed ? 200 : 201).json(order);
  } catch (err) {
    next(err);
  }
}

export async function getOrder(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const order = await ordersService.getOrderById(String(req.params.id), req.user!);
    res.status(200).json(order);
  } catch (err) {
    next(err);
  }
}

export async function updateOrderStatus(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const order = await ordersService.transitionOrderStatus(
      String(req.params.id),
      req.body.status,
      req.user!,
      req.body.reason
    );
    res.status(200).json({
      success: true,
      ...order,
    });
  } catch (err) {
    next(err);
  }
}
