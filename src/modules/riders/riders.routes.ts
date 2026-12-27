import { Router } from 'express';
import { authenticate, authorize } from '../../middleware/auth.js';
import { validateBody } from '../../middleware/validate.js';
import * as ridersController from './riders.controller.js';
import { updateLocationSchema } from './riders.service.js';

export const ridersRouter = Router();

ridersRouter.post(
  '/:id/location',
  authenticate,
  authorize('RIDER', 'ADMIN'),
  validateBody(updateLocationSchema),
  ridersController.updateLocation
);

ridersRouter.get(
  '/:id/offers',
  authenticate,
  authorize('RIDER', 'ADMIN'),
  ridersController.getOffers
);

ridersRouter.post(
  '/:id/offers/:offerId/accept',
  authenticate,
  authorize('RIDER'),
  ridersController.acceptOffer
);

ridersRouter.post(
  '/:id/offers/:offerId/reject',
  authenticate,
  authorize('RIDER'),
  ridersController.rejectOffer
);
