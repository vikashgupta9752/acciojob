import { NextFunction, Request, Response, Router } from 'express';
import { authenticate, authorize } from '../../middleware/auth.js';
import { validateBody } from '../../middleware/validate.js';
import { AuthenticatedRequest } from '../../types/index.js';
import { sendSuccess } from '../../utils/response.js';
import * as restaurantsService from './restaurants.service.js';

export const restaurantsRouter = Router();

restaurantsRouter.get('/', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const restaurants = await restaurantsService.listRestaurants();
    sendSuccess(res, { restaurants });
  } catch (err) {
    next(err);
  }
});

restaurantsRouter.get('/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const restaurant = await restaurantsService.getRestaurantById(String(req.params.id));
    sendSuccess(res, restaurant);
  } catch (err) {
    next(err);
  }
});

restaurantsRouter.post(
  '/:id/menu',
  authenticate,
  authorize('RESTAURANT', 'ADMIN'),
  validateBody(restaurantsService.createMenuItemSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const item = await restaurantsService.addMenuItem(
        String(req.params.id),
        req.user!.userId,
        req.user!.role,
        req.body
      );
      sendSuccess(res, item, 201);
    } catch (err) {
      next(err);
    }
  }
);

restaurantsRouter.patch(
  '/:id/menu/:itemId',
  authenticate,
  authorize('RESTAURANT', 'ADMIN'),
  validateBody(restaurantsService.updateMenuItemSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const item = await restaurantsService.updateMenuItem(
        String(req.params.id),
        String(req.params.itemId),
        req.user!.userId,
        req.user!.role,
        req.body
      );
      sendSuccess(res, item);
    } catch (err) {
      next(err);
    }
  }
);
