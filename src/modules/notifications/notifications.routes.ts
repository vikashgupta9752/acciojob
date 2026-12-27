import { NextFunction, Response, Router } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma.js';
import { authenticate } from '../../middleware/auth.js';
import { AuthenticatedRequest } from '../../types/index.js';
import { Errors } from '../../utils/errors.js';
import { sendSuccess } from '../../utils/response.js';

export async function createNotification(input: {
  userId: string;
  type: string;
  title: string;
  message: string;
  metadata?: Record<string, unknown>;
}) {
  return prisma.notification.create({
    data: {
      userId: input.userId,
      type: input.type,
      title: input.title,
      message: input.message,
      metadata: (input.metadata ?? undefined) as Prisma.InputJsonValue | undefined,
    },
  });
}

export async function listUserNotifications(userId: string) {
  return prisma.notification.findMany({
    where: { userId },
    orderBy: { createdAt: 'desc' },
    take: 50,
  });
}

export async function markNotificationRead(id: string, userId: string) {
  const notif = await prisma.notification.findUnique({ where: { id } });
  if (!notif) throw Errors.notFound('Notification not found');
  if (notif.userId !== userId) throw Errors.forbidden('Cannot access another user notification');

  return prisma.notification.update({
    where: { id },
    data: { isRead: true },
  });
}

export const notificationsRouter = Router();

notificationsRouter.get(
  '/',
  authenticate,
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const notifications = await listUserNotifications(req.user!.userId);
      sendSuccess(res, { notifications });
    } catch (err) {
      next(err);
    }
  }
);

notificationsRouter.patch(
  '/:id/read',
  authenticate,
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const notification = await markNotificationRead(
        String(req.params.id),
        req.user!.userId
      );
      sendSuccess(res, notification);
    } catch (err) {
      next(err);
    }
  }
);
