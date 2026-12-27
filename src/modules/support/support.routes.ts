import { NextFunction, Response, Router } from 'express';
import { authenticate } from '../../middleware/auth.js';
import { validateBody } from '../../middleware/validate.js';
import { AuthenticatedRequest } from '../../types/index.js';
import * as supportService from './support.service.js';

export const supportRouter = Router();

supportRouter.post(
  '/ask',
  authenticate,
  validateBody(supportService.askSupportSchema),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const result = await supportService.askCustomerSupport(
        req.body.question,
        req.body.orderId,
        req.user!
      );
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  }
);
