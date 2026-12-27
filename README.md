# Tomato Live: Order Dispatch and Live Tracking System

A production-grade, concurrency-safe food delivery and real-time logistics backend built with **Node.js**, **TypeScript (ESM)**, **Express.js**, **PostgreSQL (Prisma)**, **Redis GEO / PubSub**, **BullMQ**, **Server-Sent Events (SSE)**, and **OpenAPI / Swagger**.

---

## 1. Project Overview

Tomato Live orchestrates the full lifecycle of on-demand food delivery: idempotent order placement, HMAC-SHA256 verified payment webhooks, a strictly enforced order state machine, high-frequency rider GPS ingestion into Redis GEO, asynchronous BullMQ dispatch with 30-second expiring offers, database-enforced single-assignment and rider-capacity invariants, live SSE customer tracking with dynamic ETA estimation, and grounded AI customer support.

---

## 2. Features

- **Role-Based JWT Authentication & Ownership Checks**: `CUSTOMER`, `RESTAURANT`, `RIDER`, and `ADMIN` roles with bcrypt password hashing and Zod request validation.
- **Idempotent Order Creation**: Server-calculated totals, availability verification, and `(customerId, idempotencyKey)` database uniqueness.
- **Centralized Order State Machine**: Enforces `PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED` (plus role-scoped `CANCELLED`), payment verification before acceptance, audit trail in `OrderStatusHistory`, and HTTP `409` on illegal transitions.
- **Zero-Trust Payment Webhooks**: Raw-body HMAC-SHA256 verification via `crypto.timingSafeEqual`, replay-window timestamp tolerance, unique `WebhookEvent.eventId`, and order-total validation inside atomic transactions.
- **High-Frequency Rider Location Ingestion**: 5-second GPS pings written to Redis GEO (`riders:locations`) and `riders:last_seen` sorted set for 60-second offline detection without flooding PostgreSQL.
- **Asynchronous Concurrency-Safe Dispatch Engine**: BullMQ worker pool + PostgreSQL `SELECT ... FOR UPDATE` row locking, atomic capacity reservation, 30-second BullMQ delayed expiry jobs, and backoff retries.
- **Live SSE Tracking & Dynamic ETA**: Multi-subscriber Server-Sent Events backed by Redis Pub/Sub across separate API and worker processes.
- **Grounded AI Customer Support**: OpenAI tool-calling (with deterministic fallback when `OPENAI_API_KEY` is unset) backed by 5 PostgreSQL/Redis tools and operational delay classification.
- **OpenAPI / Swagger Documentation**: Interactive UI exposed at `/docs` and JSON schema at `/docs.json`.

---

## 3. Architecture Diagram

```mermaid
flowchart LR
  Customer["Customer / Client"] -->|HTTPS REST + JWT| API["Express API Server (src/server.ts)"]
  Restaurant["Restaurant Portal"] -->|Order Status API| API
  Rider["Rider App (5s GPS pings)"] -->|Location + Offer Accept| API
  PayGW["Payment Provider"] -->|Signed Webhook| API

  API -->|Transactions & Locks| PG[("PostgreSQL + Prisma")]
  API -->|GEOADD / ZADD| Redis[("Redis GEO + PubSub")]
  API -->|Enqueue Jobs| BullMQ["BullMQ Queues"]

  BullMQ -->|Consume| Worker["Dispatch & Expiry Workers (src/workers/index.ts)"]
  Worker -->|GEOSEARCH + ZSCORE| Redis
  Worker -->|FOR UPDATE + Offer/Expiry| PG
  Worker -->|Tracking Events| Redis

  Redis -->|Pub/Sub Channel| API
  API -->|SSE event: tracking| Customer
```

---

## 4. Technology Stack

| Layer | Technology |
| --- | --- |
| Runtime & Language | Node.js 22+, TypeScript (ES Modules) |
| HTTP Framework | Express.js, Helmet, CORS, Pino |
| Primary Database | PostgreSQL + Prisma ORM (`Decimal` money types, partial unique index, row locks) |
| Geospatial & Pub/Sub | Redis (`GEOADD`, `GEOSEARCH`, `ZSET`, `PUBLISH`/`SUBSCRIBE`) |
| Background Jobs | BullMQ (dispatch queue, 30s delayed offer expiry queue, order events queue) |
| Validation & Docs | Zod, Swagger UI (`/docs`) |
| AI Support | OpenAI Function Calling + deterministic grounded fallback |
| Testing | Vitest + Supertest |
| Containerization | Docker + Docker Compose |

---

## 5. Database Schema Explanation

The PostgreSQL schema ([`prisma/schema.prisma`](prisma/schema.prisma)) contains normalized models:

- **`User`, `Customer`, `Restaurant`, `MenuItem`, `Rider`**: Identity, role profiles, menu pricing/availability, and rider capacity (`capacity`, `activeOrders`, `isOnline`, `lastLocationAt`).
- **`Order` & `OrderItem`**: Stores server-computed `total` (`Decimal(10,2)`), `status`, `paymentStatus`, `deliveryLat`/`deliveryLng`, and `@@unique([customerId, idempotencyKey])`.
- **`DispatchOffer`**: Tracks per-rider 30-second offers (`PENDING`, `ACCEPTED`, `REJECTED`, `EXPIRED`, `INVALIDATED`) indexed by `(riderId, status)` and `(orderId, status)`.
- **`RiderAssignment`**: Links an order to its assigned rider (`ACTIVE`, `COMPLETED`, `CANCELLED`). Enforced at the PostgreSQL level with a partial unique index `RiderAssignment_active_order_key` on `("orderId") WHERE status = 'ACTIVE'` so no order can ever have two active riders.
- **`Payment` & `WebhookEvent`**: Records payment state and enforces unique `WebhookEvent.eventId` to block replay attacks.
- **`OrderStatusHistory`, `Notification`, `DelayClassification`**: Full transition audit trail, user notifications, and operational delay analytics.
- **`RiderLocation`**: Optional historical location table; live 5-second pings stay in Redis GEO to keep PostgreSQL write load minimal.

---

## 6. API Documentation

Interactive Swagger UI is served at **`/docs`** (OpenAPI JSON at **`/docs.json`**).

Key endpoints:
- `GET /health` — PostgreSQL & Redis connectivity check
- `POST /api/auth/register` / `POST /api/auth/login` / `GET /api/auth/me`
- `GET /api/restaurants` / `GET /api/restaurants/:id` / `POST /api/restaurants/:id/menu`
- `POST /api/orders` — Create order (requires `CUSTOMER` JWT + `Idempotency-Key` header)
- `GET /api/orders/:id` — Order details (`{ id, status, total, ... }`)
- `POST /api/orders/:id/status` — Validated state machine transitions
- `GET /api/orders/:id/track` — Live SSE tracking (`event: tracking`)
- `POST /api/payments/webhook` — HMAC-SHA256 signed webhook receiver
- `POST /api/riders/:id/location` — 5s GPS ping ingestion into Redis GEO
- `GET /api/riders/:id/offers` — Active pending offers (`{ offers: [{ offer_id, order_id }] }`)
- `POST /api/riders/:id/offers/:offerId/accept` — Atomic offer acceptance
- `POST /api/riders/:id/offers/:offerId/reject` — Reject offer & trigger next candidate
- `POST /api/support/ask` — Grounded AI customer support & delay classification
- `POST /api/eval/actors` — Bulk actor generator (active only when `ENABLE_EVAL_ENDPOINTS=true`)

---

## 7. Authentication Instructions

1. Register or login via `POST /api/auth/register` or `POST /api/auth/login` to receive a JWT `token`.
2. Pass `Authorization: Bearer <token>` on all protected endpoints.
3. For SSE `EventSource` clients that cannot set headers, `?token=<jwt>` is also supported on `GET /api/orders/:id/track`.

All errors follow a consistent envelope:
```json
{
  "success": false,
  "error": {
    "code": "ERROR_CODE",
    "message": "Human-readable message",
    "details": null
  }
}
```

---

## 8. Environment Configuration

Copy `.env.example` to `.env` and configure:

```env
PORT=3000
DATABASE_URL=postgresql://postgres:postgres@localhost:5432/tomato_live?schema=public
REDIS_URL=redis://localhost:6379
JWT_SECRET=your_32_char_plus_secret
PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test
WEBHOOK_TOLERANCE_SECONDS=300
DISPATCH_SEARCH_RADIUS_KM=15
OFFER_TTL_MS=30000
RIDER_OFFLINE_THRESHOLD_MS=60000
AVG_DELIVERY_SPEED_KMH=25
OPENAI_API_KEY=
ENABLE_EVAL_ENDPOINTS=false
```

---

## 9. Local Installation

```bash
npm install
npx prisma generate
npm run prisma:migrate
npm run prisma:seed
npm run build
```

---

## 10. Docker Setup

Start PostgreSQL, Redis, API server, and background Worker together:

```bash
docker compose up --build -d
```

Check health:
```bash
curl http://localhost:3000/health
```

---

## 11. Database Migration Commands

```bash
# Development (creates & applies migration)
npm run prisma:migrate:dev

# Production / CI (applies committed migrations)
npm run prisma:migrate

# Seed demo data
npm run prisma:seed
```

---

## 12. Starting API and Worker

The API server and BullMQ worker run as separate processes sharing the same codebase:

```bash
# Development
npm run dev
npm run dev:worker

# Production
npm run build
npm start
npm run start:worker
```

---

## 13. Running Tests

Ensure PostgreSQL and Redis are running and `DATABASE_URL` / `REDIS_URL` are set:

```bash
# All tests (unit + integration + 100-rider/300-order concurrency test)
npm test

# Individual suites
npm run test:unit
npm run test:integration
npm run test:concurrency
```

---

## 14. Running Load Simulator

```bash
npm run simulate
```

Configurable via environment variables: `SIM_RIDERS=100`, `SIM_ORDERS=240`, `SIM_RIDER_CAPACITY=3`, `SIM_PING_INTERVAL_MS=5000`, `SIM_REJECT_PROBABILITY=0.15`.

---

## 15. Deployment Instructions

### Option A: Deploy API to Vercel (Serverless + Fluid Compute)

This repository includes a default Express export in [`src/app.ts`](src/app.ts) and [`vercel.json`](vercel.json) so the Express API deploys to Vercel with zero manual bundling:

1. Push the repository to GitHub (`https://github.com/vikashgupta9752/acciojob`).
2. Provision a managed **PostgreSQL** database (e.g., Neon, Supabase, or Vercel Marketplace Postgres) and a managed **Redis** instance (e.g., Upstash Redis with `rediss://` TLS URL).
3. Run database migrations against your production database:
   ```bash
   DATABASE_URL="<production-postgres-url>" npx prisma migrate deploy
   ```
4. Import the GitHub repository in **Vercel Dashboard** → **Add New Project**.
5. Set Environment Variables in Vercel Project Settings:
   - `DATABASE_URL` — PostgreSQL connection string
   - `REDIS_URL` — Redis / Upstash connection string (`rediss://...`)
   - `JWT_SECRET` — strong random secret (>= 32 chars)
   - `PAYMENT_WEBHOOK_SECRET` — e.g. `whsec_aiopen_r2_test`
   - `ENABLE_EVAL_ENDPOINTS` — `false` in production (or `true` in staging/eval)
   - `OPENAI_API_KEY` — optional (falls back to deterministic support when empty)
6. Deploy! Swagger UI will be live at `https://<your-vercel-domain>/docs`, and healthcheck at `/health`.

> **Background Worker Process**: BullMQ dispatch & 30-second offer expiry workers (`node dist/workers/index.js`) run as a persistent background process. Deploy the worker from [`Dockerfile`](Dockerfile) (overriding CMD to `["node", "dist/workers/index.js"]`) on Railway, Render, Fly.io, or Vercel Daemons pointing to the same `DATABASE_URL` and `REDIS_URL`.

### Option B: Containerized Cloud Deployment (Docker)

1. Provision managed **PostgreSQL** and **Redis** instances.
2. Build and push the Docker image from `Dockerfile` (multi-stage Node 22 Alpine build).
3. Deploy **two services** from the same image:
   - **API Service**: `RUN_MIGRATIONS=true`, command `node dist/server.js`, expose port `3000`, healthcheck `/health`.
   - **Worker Service**: command `node dist/workers/index.js` (horizontally scalable).
4. Set `JWT_SECRET`, `PAYMENT_WEBHOOK_SECRET`, `DATABASE_URL`, `REDIS_URL`, and keep `ENABLE_EVAL_ENDPOINTS=false` in production.

---

## 16. Concurrency Strategy & 17. Rider Assignment Algorithm

### How double assignment is prevented
1. **Consistent Row-Lock Ordering**: Both dispatch and acceptance acquire PostgreSQL `SELECT ... FOR UPDATE` locks in strict order (`Order` -> `Rider` -> `DispatchOffer`), eliminating deadlocks.
2. **Conditional Atomic Update**: `UPDATE "Order" SET "riderId" = $1 WHERE id = $2 AND "riderId" IS NULL AND status = 'READY'` guarantees only one transaction can claim an unassigned order.
3. **Partial Unique Index**: PostgreSQL enforces `CREATE UNIQUE INDEX "RiderAssignment_active_order_key" ON "RiderAssignment"("orderId") WHERE status = 'ACTIVE'`. Even under race conditions, the database physically rejects a second active assignment.
4. **Competing Offer Invalidation**: Accepting one offer marks all other `PENDING` offers for that order as `INVALIDATED` in the same transaction.

### What happens when a rider accepts after offer expiration
- Every `DispatchOffer` stores `expiresAt = createdAt + 30s`, backed by a BullMQ delayed job (`delay: 30000`) that marks unresponded `PENDING` offers as `EXPIRED` and immediately enqueues the next dispatch cycle.
- Even if a rider calls `POST /api/riders/:id/offers/:offerId/accept` at `30.001s` before the delayed worker runs, the acceptance transaction locks the `DispatchOffer` row and checks `offer.status === 'EXPIRED' || offer.expiresAt <= now`, returning **HTTP `409 Conflict` (`OFFER_EXPIRED`)**.

### How rider capacity is reserved atomically
- During **offer creation**, the dispatch worker locks the candidate `Rider` row (`FOR UPDATE`) and checks `rider.activeOrders + activePendingOffers < rider.capacity`. This prevents two concurrent workers from sending conflicting offers beyond a rider's available capacity.
- During **acceptance**, the transaction executes `UPDATE "Rider" SET "activeOrders" = "activeOrders" + 1 WHERE id = $1 AND "activeOrders" < capacity`, reinforced by a PostgreSQL `CHECK ("activeOrders" >= 0 AND "activeOrders" <= "capacity")` constraint.
- Capacity is atomically decremented when the order transitions to `DELIVERED` or `CANCELLED`.

### How location writes scale
- 5-second rider pings execute an O(log N) Redis pipeline (`GEOADD riders:locations` + `ZADD riders:last_seen`) and update only `Rider.lastLocationAt` without inserting rows into `RiderLocation`.
- Dispatch executes `GEOSEARCH ... BYRADIUS ... ASC WITHDIST` in Redis and filters out riders whose `riders:last_seen` score is older than 60 seconds (no reliance on fragile in-memory timers).

### How queue retries work
- If all nearby eligible riders are offline, at capacity, or have rejected/timed out, the dispatch worker schedules a delayed BullMQ retry (`delay = DISPATCH_RETRY_BACKOFF_MS * attempt`, up to `DISPATCH_MAX_RETRIES`).
- On `offer-expiry` or explicit `POST /api/riders/:id/offers/:offerId/reject`, a new `dispatch-order` job is enqueued immediately to offer the order to the next-nearest eligible rider.

---

## 18. Payment Webhook Verification & Replay Attack Prevention

1. **Raw Body Capture**: `express.json({ verify })` preserves the exact unmodified `Buffer` (`req.rawBody`) before JSON parsing.
2. **Timestamp Tolerance**: `X-Signature: t=<unix>,v1=<hex>` validates `|now - t| <= WEBHOOK_TOLERANCE_SECONDS` (default 300s) to reject stale captured requests.
3. **Constant-Time HMAC Check**: Computes `HMAC-SHA256(PAYMENT_WEBHOOK_SECRET, "${t}.${rawBody}")` and compares via `crypto.timingSafeEqual`.
4. **Replay Protection**: Inside a PostgreSQL transaction, `WebhookEvent.eventId` (unique constraint) is inserted before updating `Order.paymentStatus` and `Payment.status`. Any replayed `eventId` triggers `P2002` and is rejected with HTTP `409 Conflict`.
5. **Amount Validation**: Order total is compared in integer cents against `data.amount`; mismatches roll back the transaction and return HTTP `400`.

---

## 19. ETA Calculation Approach

`calculateEtaMinutes` in [`src/utils/geo.ts`](src/utils/geo.ts) computes real Haversine distances from Redis GEO rider coordinates:
- **`PICKED_UP`**: `max(1, round((distance(rider, delivery) / AVG_DELIVERY_SPEED_KMH) * 60))`
- **`READY` / `ACCEPTED` (rider assigned)**: `(distance(rider, restaurant) + distance(restaurant, delivery)) / speed * 60 + pickupBuffer`
- **Unassigned**: `(distance(restaurant, delivery) / speed) * 60 + prepAndDispatchBuffer`
- **`DELIVERED` / `CANCELLED`**: `0`

---

## 20. Known Limitations and Future Improvements

- **Road-Network Routing**: Currently uses Haversine great-circle distance with configurable average speed; integrating OSRM / Google Directions API would account for live traffic and one-way roads.
- **Batching / Route Optimization**: Capacity > 1 riders currently receive sequential offers; future versions can score detour cost across active legs.
- **Dead-Letter Alerting**: Add Prometheus metrics and dead-letter queue alerting for orders that exhaust `DISPATCH_MAX_RETRIES`.
