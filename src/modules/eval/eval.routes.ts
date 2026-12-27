import bcrypt from 'bcrypt';
import crypto from 'crypto';
import { NextFunction, Request, Response, Router } from 'express';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { prisma } from '../../database/prisma.js';
import { REDIS_KEYS, redis } from '../../database/redis.js';
import { signJwt } from '../../middleware/auth.js';
import { validateBody } from '../../middleware/validate.js';
import { Errors } from '../../utils/errors.js';

const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(500).default(10),
  restaurants: z.number().int().min(0).max(100).default(2),
  customers: z.number().int().min(0).max(500).default(10),
  near: z
    .object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
    })
    .default({ lat: 30.9, lng: 75.85 }),
  rider_capacity: z.number().int().min(1).max(20).default(2),
});

export const evalRouter = Router();

evalRouter.use((_req, _res, next) => {
  if (!env.ENABLE_EVAL_ENDPOINTS) {
    return next(Errors.notFound('Evaluation endpoints are disabled'));
  }
  next();
});

evalRouter.post(
  '/actors',
  validateBody(evalActorsSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { riders, restaurants, customers, near, rider_capacity } = req.body as z.infer<
        typeof evalActorsSchema
      >;

      const batchTag = crypto.randomUUID().slice(0, 8);
      const sharedPasswordHash = await bcrypt.hash('EvalPass123!', 6);
      const now = new Date();
      const nowMs = now.getTime();

      const createdRiders: Array<{ id: string; token: string; capacity: number }> = [];
      const createdRestaurants: Array<{
        id: string;
        token: string;
        menu_items: Array<{ id: string; name: string; price: number }>;
      }> = [];
      const createdCustomers: Array<{ id: string; token: string }> = [];

      const redisPipeline = redis.pipeline();

      await prisma.$transaction(async (tx) => {
        for (let i = 0; i < riders; i++) {
          const email = `eval-rider-${batchTag}-${i}@tomato.local`;
          const lat = near.lat + (Math.random() - 0.5) * 0.02;
          const lng = near.lng + (Math.random() - 0.5) * 0.02;

          const user = await tx.user.create({
            data: {
              email,
              passwordHash: sharedPasswordHash,
              name: `Eval Rider ${i}`,
              role: 'RIDER',
            },
          });

          const rider = await tx.rider.create({
            data: {
              userId: user.id,
              isOnline: true,
              capacity: rider_capacity,
              activeOrders: 0,
              lastLocationAt: now,
            },
          });

          redisPipeline.geoadd(REDIS_KEYS.RIDER_LOCATIONS_GEO, lng, lat, rider.id);
          redisPipeline.zadd(REDIS_KEYS.RIDER_LAST_SEEN_ZSET, nowMs, rider.id);

          createdRiders.push({
            id: rider.id,
            token: signJwt({
              userId: user.id,
              email: user.email,
              role: 'RIDER',
              actorId: rider.id,
            }),
            capacity: rider.capacity,
          });
        }

        for (let i = 0; i < restaurants; i++) {
          const email = `eval-rest-${batchTag}-${i}@tomato.local`;
          const lat = near.lat + (Math.random() - 0.5) * 0.01;
          const lng = near.lng + (Math.random() - 0.5) * 0.01;

          const user = await tx.user.create({
            data: {
              email,
              passwordHash: sharedPasswordHash,
              name: `Eval Restaurant ${i}`,
              role: 'RESTAURANT',
            },
          });

          const restaurant = await tx.restaurant.create({
            data: {
              userId: user.id,
              name: `Eval Kitchen ${i}`,
              address: `Sector ${i + 1}, Test City`,
              lat,
              lng,
              isOpen: true,
              menuItems: {
                create: [
                  { name: 'Signature Tomato Bowl', price: 125, isAvailable: true },
                  { name: 'Margherita Pizza', price: 250, isAvailable: true },
                ],
              },
            },
            include: { menuItems: true },
          });

          createdRestaurants.push({
            id: restaurant.id,
            token: signJwt({
              userId: user.id,
              email: user.email,
              role: 'RESTAURANT',
              actorId: restaurant.id,
            }),
            menu_items: restaurant.menuItems.map((m) => ({
              id: m.id,
              name: m.name,
              price: Number(m.price),
            })),
          });
        }

        for (let i = 0; i < customers; i++) {
          const email = `eval-cust-${batchTag}-${i}@tomato.local`;

          const user = await tx.user.create({
            data: {
              email,
              passwordHash: sharedPasswordHash,
              name: `Eval Customer ${i}`,
              role: 'CUSTOMER',
            },
          });

          const customer = await tx.customer.create({
            data: {
              userId: user.id,
              defaultAddress: `House ${i + 1}, Test City`,
              defaultLat: near.lat + (Math.random() - 0.5) * 0.02,
              defaultLng: near.lng + (Math.random() - 0.5) * 0.02,
            },
          });

          createdCustomers.push({
            id: customer.id,
            token: signJwt({
              userId: user.id,
              email: user.email,
              role: 'CUSTOMER',
              actorId: customer.id,
            }),
          });
        }
      });

      if (riders > 0) {
        await redisPipeline.exec();
      }

      res.status(201).json({
        riders: createdRiders,
        restaurants: createdRestaurants,
        customers: createdCustomers,
      });
    } catch (err) {
      next(err);
    }
  }
);
