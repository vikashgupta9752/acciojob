import { Router } from 'express';
import { authenticate, authorize } from '../../middleware/auth.js';
import { validateBody } from '../../middleware/validate.js';
import * as trackingController from '../tracking/tracking.controller.js';
import * as ordersController from './orders.controller.js';
import { createOrderSchema, updateOrderStatusSchema } from './orders.schema.js';

export const ordersRouter = Router();

ordersRouter.post(
  '/',
  authenticate,
  authorize('CUSTOMER'),
  validateBody(createOrderSchema),
  ordersController.createOrder
);

ordersRouter.get('/:id', authenticate, ordersController.getOrder);

ordersRouter.post(
  '/:id/status',
  authenticate,
  validateBody(updateOrderStatusSchema),
  ordersController.updateOrderStatus
);

ordersRouter.get('/:id/track', authenticate, trackingController.streamOrderTracking);
