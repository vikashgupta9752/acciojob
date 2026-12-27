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

function resolveCjsDefault<T>(mod: unknown): T {
  const candidate = mod as { default?: T };
  return candidate?.default ?? (mod as T);
}

export function createApp() {
  const app = express();

  const helmetFn = resolveCjsDefault<(opts?: Record<string, unknown>) => express.RequestHandler>(
    helmet
  );
  const corsFn = resolveCjsDefault<() => express.RequestHandler>(cors);
  const pinoHttpFn = resolveCjsDefault<(opts?: unknown) => express.RequestHandler>(pinoHttp);

  app.use(helmetFn({ contentSecurityPolicy: false }));
  app.use(corsFn());

  if (env.NODE_ENV !== 'test') {
    app.use(pinoHttpFn({ logger }));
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
    const withTimeout = <T>(promise: Promise<T>, ms: number, label: string): Promise<T> =>
      Promise.race([
        promise,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`${label} check timed out after ${ms}ms`)), ms)
        ),
      ]);

    const hasDb = Boolean(
      process.env.DATABASE_URL_POOLED ||
        process.env.POSTGRES_PRISMA_URL ||
        process.env.DATABASE_URL ||
        process.env.POSTGRES_URL
    );
    const hasRedis = Boolean(process.env.REDIS_URL || process.env.KV_URL);

    try {
      if (process.env.VERCEL && !hasDb) {
        throw new Error('DATABASE_URL environment variable is not configured');
      }
      if (process.env.VERCEL && !hasRedis) {
        throw new Error('REDIS_URL environment variable is not configured');
      }

      await withTimeout(prisma.$queryRaw`SELECT 1`, 3000, 'PostgreSQL');
      const pong = await withTimeout(redis.ping(), 3000, 'Redis');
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

  app.get('/', (req: Request, res: Response) => {
    const accept = req.headers.accept ?? '';
    if (accept.includes('text/html') && !accept.startsWith('application/json')) {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.status(200).send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Tomato Live — Order Dispatch & Live Tracking API</title>
  <style>
    :root { color-scheme: dark; }
    body { font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; background: #0b0f17; color: #e5e7eb; margin: 0; padding: 32px 20px; }
    .wrap { max-width: 860px; margin: 0 auto; }
    .card { background: #131a26; border: 1px solid #243044; border-radius: 14px; padding: 24px; margin-bottom: 20px; }
    h1 { margin: 0 0 8px; font-size: 28px; color: #fff; }
    .sub { color: #9ca3af; margin: 0 0 20px; }
    .row { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; }
    .btn { display: inline-block; padding: 10px 16px; border-radius: 8px; text-decoration: none; font-weight: 600; font-size: 14px; }
    .btn-primary { background: #ef4444; color: #fff; }
    .btn-secondary { background: #1f2937; color: #e5e7eb; border: 1px solid #374151; }
    .badge { display: inline-flex; align-items: center; gap: 8px; padding: 6px 12px; border-radius: 999px; font-size: 13px; font-weight: 600; background: #1f2937; }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: #9ca3af; }
    .ok .dot { background: #22c55e; }
    .warn .dot { background: #f59e0b; }
    code { background: #0f172a; padding: 2px 6px; border-radius: 4px; font-size: 13px; color: #fca5a5; }
    ul { margin: 12px 0 0; padding-left: 20px; color: #cbd5e1; line-height: 1.7; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <h1>Tomato Live: Order Dispatch & Live Tracking</h1>
      <p class="sub">Production-grade food delivery dispatch, HMAC webhook verification, Redis GEO tracking, SSE streaming, and AI support backend.</p>
      <div class="row">
        <a class="btn btn-primary" href="/docs">Open Swagger API Docs (/docs)</a>
        <a class="btn btn-secondary" href="/docs.json">OpenAPI Spec (/docs.json)</a>
        <a class="btn btn-secondary" href="/health">Health JSON (/health)</a>
        <span id="healthBadge" class="badge"><span class="dot"></span><span id="healthText">Checking Postgres & Redis...</span></span>
      </div>
    </div>
    <div class="card">
      <strong>Core Endpoints</strong>
      <ul>
        <li><code>POST /api/auth/register</code> &amp; <code>POST /api/auth/login</code> — JWT RBAC (CUSTOMER, RESTAURANT, RIDER, ADMIN)</li>
        <li><code>POST /api/orders</code> — Idempotent order creation (<code>Idempotency-Key</code>) + server total</li>
        <li><code>POST /api/payments/webhook</code> — Raw-body HMAC-SHA256 verification + replay guard</li>
        <li><code>POST /api/riders/:id/location</code> &amp; <code>GET /api/riders/:id/offers</code> — Redis GEO + BullMQ dispatch</li>
        <li><code>POST /api/riders/:id/offers/:offerId/accept</code> — Row-locked atomic assignment (30s TTL)</li>
        <li><code>GET /api/orders/:id/track</code> — Live SSE tracking stream + Haversine ETA</li>
        <li><code>POST /api/support/ask</code> — Grounded AI support + delay classification</li>
      </ul>
    </div>
  </div>
  <script>
    fetch('/health').then(async (r) => {
      const data = await r.json();
      const badge = document.getElementById('healthBadge');
      const text = document.getElementById('healthText');
      if (r.ok && data.status === 'ok') {
        badge.classList.add('ok');
        text.textContent = 'Postgres & Redis Connected';
      } else {
        badge.classList.add('warn');
        text.textContent = 'Setup needed: ' + (data?.error?.message || 'Check /health');
      }
    }).catch(() => {
      document.getElementById('healthText').textContent = 'Health check failed';
    });
  </script>
</body>
</html>`);
      return;
    }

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

  // Serve Swagger UI HTML referencing CDN assets so /docs works on Vercel serverless as well as Docker/local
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

const app = createApp();
export default app;
