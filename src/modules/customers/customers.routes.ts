import { NextFunction, Response, Router } from 'express';
import { z } from 'zod';
import { authenticate, authorize } from '../../middleware/auth.js';
import { validateBody } from '../../middleware/validate.js';
import { AuthenticatedRequest } from '../../types/index.js';
import { sendSuccess } from '../../utils/response.js';
import * as customersService from './customers.service.js';

export const customersRouter = Router();

const updateCustomerSchema = z.object({
  phone: z.string().min(5).max(20).optional(),
  defaultAddress: z.string().min(2).max(255).optional(),
  defaultLat: z.number().min(-90).max(90).optional(),
  defaultLng: z.number().min(-180).max(180).optional(),
});

customersRouter.get(
  '/me',
  authenticate,
  authorize('CUSTOMER'),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const customer = await customersService.getCustomerByUserId(req.user!.userId);
      sendSuccess(res, customer);
    } catch (err) {
      next(err);
    }
  }
);

customersRouter.patch(
  '/me',
  authenticate,
  authorize('CUSTOMER'),
  validateBody(updateCustomerSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const customer = await customersService.updateCustomerProfile(req.user!.userId, req.body);
      sendSuccess(res, customer);
    } catch (err) {
      next(err);
    }
  }
);
