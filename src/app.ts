import cors from 'cors';
import express, { Request, Response } from 'express';
import helmet from 'helmet';
import pinoHttp from 'pino-http';
import { env } from './config/env.js';
import { logger } from './config/logger.js';
import { openApiSpec } from './config/swagger.js';
import { prisma } from './database/prisma.js';
import { redis } from './database/redis.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { authRouter } from './modules/auth/auth.routes.js';
import { customersRouter } from './modules/customers/customers.routes.js';
import { evalRouter } from './modules/eval/eval.routes.js';
import { notificationsRouter } from './modules/notifications/notifications.routes.js';
import { ordersRouter } from './modules/orders/orders.routes.js';
import { paymentsRouter } from './modules/payments/payments.routes.js';
import { restaurantsRouter } from './modules/restaurants/restaurants.routes.js';
import { ridersRouter } from './modules/riders/riders.routes.js';
import { supportRouter } from './modules/support/support.routes.js';
import { usersRouter } from './modules/users/users.routes.js';
import { AuthenticatedRequest } from './types/index.js';

export function createApp() {
  const app = express();

  const helmetMiddleware =
    (helmet as unknown as { default?: (opts?: Record<string, unknown>) => express.RequestHandler })
      .default ??
    (helmet as unknown as (opts?: Record<string, unknown>) => express.RequestHandler);
  app.use(helmetMiddleware({ contentSecurityPolicy: false }));
  app.use(cors());

  if (env.NODE_ENV !== 'test') {
    app.use(
      (pinoHttp as unknown as (opts: unknown) => express.RequestHandler)({
        logger,
      })
    );
  }

  // Capture raw body bytes BEFORE JSON parsing for strict HMAC webhook signature verification
  app.use(
    express.json({
      limit: '2mb',
      verify: (req, _res, buf) => {
        (req as AuthenticatedRequest).rawBody = buf;
      },
    })
  );

  app.get('/health', async (_req: Request, res: Response) => {
    try {
      await prisma.$queryRaw`SELECT 1`;
      const pong = await redis.ping();
      res.status(200).json({
        success: true,
        status: 'ok',
        postgres: 'connected',
        redis: pong === 'PONG' ? 'connected' : pong,
        timestamp: new Date().toISOString(),
      });
    } catch (err) {
      res.status(503).json({
        success: false,
        status: 'degraded',
        error: {
          code: 'HEALTHCHECK_FAILED',
          message: err instanceof Error ? err.message : 'Dependency unavailable',
          details: null,
        },
      });
    }
  });

  app.get('/', (_req: Request, res: Response) => {
    res.status(200).json({
      success: true,
      service: 'Tomato Live: Order Dispatch and Live Tracking System',
      status: 'ok',
      docs: '/docs',
      openapi: '/docs.json',
      health: '/health',
    });
  });

  app.get('/docs.json', (_req: Request, res: Response) => {
    res.json(openApiSpec);
  });

  // Serve Swagger UI HTML referencing CDN assets so /docs works on Vercel serverless (where express.static is ignored) as well as Docker/local
  app.get('/docs', (_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>Tomato Live API Docs</title>
  <link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css" />
</head>
<body>
  <div id="swagger-ui"></div>
  <script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
  <script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-standalone-preset.js"></script>
  <script>
    window.onload = function () {
      window.ui = SwaggerUIBundle({
        url: '/docs.json',
        dom_id: '#swagger-ui',
        presets: [SwaggerUIBundle.presets.apis, SwaggerUIStandalonePreset],
        layout: 'StandaloneLayout'
      });
    };
  </script>
</body>
</html>`);
  });

  app.use('/api/auth', authRouter);
  app.use('/api/users', usersRouter);
  app.use('/api/customers', customersRouter);
  app.use('/api/restaurants', restaurantsRouter);
  app.use('/api/riders', ridersRouter);
  app.use('/api/orders', ordersRouter);
  app.use('/api/payments', paymentsRouter);
  app.use('/api/support', supportRouter);
  app.use('/api/notifications', notificationsRouter);
  app.use('/api/eval', evalRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
