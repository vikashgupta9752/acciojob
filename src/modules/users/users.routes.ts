import { NextFunction, Request, Response, Router } from 'express';
import { authenticate, authorize } from '../../middleware/auth.js';
import { sendSuccess } from '../../utils/response.js';
import * as usersService from './users.service.js';

export const usersRouter = Router();

usersRouter.get(
  '/',
  authenticate,
  authorize('ADMIN'),
  async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const users = await usersService.listUsers();
      sendSuccess(res, { users });
    } catch (err) {
      next(err);
    }
  }
);
