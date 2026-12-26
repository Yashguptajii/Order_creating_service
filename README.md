# Tomato — Real-Time Food Delivery Backend

High-concurrency food delivery backend designed for city-scale operations (100,000+ orders/day). Handles idempotent order lifecycle management, asynchronous BullMQ rider dispatch with zero double assignments, high-frequency Redis GEO rider tracking, signed payment webhooks, real-time WebSocket & SSE delivery tracking with live ETA, grounded AI order support, and Redis sliding-window rate limiting.

## Tech Stack

- **Runtime & HTTP:** Node.js (20+), Express
- **Database:** PostgreSQL 16 (`pg` with raw SQL, row-level locks, triggers, and partial unique indexes)
- **In-Memory Store & Queue:** Redis 7 (`ioredis`) + BullMQ
- **Realtime:** WebSockets (`ws`) + Server-Sent Events (SSE) over Redis Pub/Sub
- **Auth & Validation:** JWT (`jsonwebtoken`) with Redis auth cache, `bcryptjs`, `zod`
- **AI Support:** Gemini API (native `fetch` function/tool calling + grounded deterministic fallback)
- **API Docs & Containers:** OpenAPI 3.0 (`swagger-ui-express` at `/docs`), Docker & Docker Compose

---

## System Architecture

```mermaid
flowchart TB
    Client["Clients & Automated Eval Suite<br/>Orders, 5s GPS pings, offer accepts, live tracking"]

    API["Express API Server (index.js + src/app.js)<br/>• Auth & role checks (M1)<br/>• Orders & state machine (M2)<br/>• Signed payment webhook (M6)<br/>• Rider location ingest (M3)<br/>• AI support tool-calling (M7)<br/>• Redis sliding-window rate limiting"]

    RT["Realtime Gateway (src/realtime/)<br/>• WebSocket (/ws/orders/:id/track)<br/>• SSE (GET /api/orders/:id/track)<br/>• Live coordinates, status & ETA (M5)"]

    Worker["BullMQ Dispatch Worker (src/worker/)<br/>• Finds nearest free online rider<br/>• Creates 30s offers & re-dispatches on timeout (M4)"]

    PG[("PostgreSQL 16<br/>• Source of truth for orders, users, offers, payments<br/>• State-machine triggers & FOR UPDATE row locks<br/>• Partial unique index & capacity constraints")]

    Redis[("Redis 7<br/>• GEO index (riders:geo) + 60s online TTLs<br/>• Auth cache, active-order sets & rate limits<br/>• BullMQ queues & live Pub/Sub channels")]

    Client -->|REST + JWT| API
    Client <-->|WebSocket / SSE| RT

    API -->|Transactions & Locks| PG
    API -->|5s Pings, Enqueue READY, Publish| Redis

    Redis -->|dispatch-order & offer-timeout jobs| Worker
    Worker -->|GEOSEARCH & Online Check| Redis
    Worker -->|Create / Expire Offers| PG

    Redis -->|track:order Pub/Sub| RT
```

### Project Structure

```text
.
├── Dockerfile
├── docker-compose.yml
├── index.js                         # HTTP server, WebSocket gateway & worker bootstrap
├── openapi.json                     # OpenAPI 3.0 spec served at /docs
├── sql/
│   └── schema.sql                   # PostgreSQL tables, constraints, indexes & triggers
└── src/
    ├── app.js                       # Express app, raw-body webhook, rate limits, error handler
    ├── config/
    │   ├── db.js                    # pg Pool & withTransaction helper
    │   └── redis.js                 # Dedicated ioredis clients (commands, Pub/Sub, BullMQ)
    ├── middleware/
    │   ├── auth.validation.js       # JWT sign/verify, Redis auth cache, role guard
    │   ├── validate.js              # Zod validation middleware
    │   ├── rateLimit.js             # Bonus: Redis sliding-window rate limiter
    │   └── *.validator.js           # Request payload validators
    ├── queues/
    │   └── dispatch.queue.js        # BullMQ queue producers (dispatch-order, offer-timeout)
    ├── realtime/
    │   ├── tracking.hub.js          # Shared Redis Pub/Sub manager & order snapshots
    │   └── ws.server.js             # WebSocket tracking gateway (ws)
    ├── routes/
    │   ├── auth.route.js            # /api/auth/*
    │   ├── order.route.js           # /api/orders/* (including SSE /track)
    │   ├── payment.route.js         # /api/payments/webhook (raw body)
    │   ├── rider.route.js           # /api/riders/* (location, offers, accept)
    │   ├── support.route.js         # /api/support/ask
    │   └── eval.route.js            # /api/eval/actors (env-flagged)
    ├── services/
    │   ├── auth.service.js
    │   ├── order.service.js
    │   ├── payment.service.js
    │   ├── location.service.js
    │   ├── dispatch.service.js
    │   ├── support.service.js
    │   └── eval.service.js
    ├── worker/
    │   └── dispatch.worker.js       # BullMQ worker for async dispatch & 30s timeouts
    ├── utils/
    │   ├── AppError.js              # Consistent operational error class
    │   ├── Asynchandler.js          # Express async error wrapper
    │   ├── geo.js                   # Haversine distance & road-adjusted ETA math
    │   └── zone.js                  # Spatial grid zone upsert helper
    ├── scripts/
    │   └── simulate.js              # G2: 100 moving riders + 200/300 orders load simulator
    └── test/
        ├── dispatch.race.test.js    # G1: Concurrency, capacity & timeout race tests
        └── full.e2e.test.js         # End-to-end verification (M2, M5, M6, M7, /docs)
```

---

## Core Modules & Engineering Design

### M1: Authentication, Roles & Consistent Errors
- Supports `customer`, `restaurant`, `rider`, and `admin` roles using signed JWTs (`issuer`, `audience`, `sub`, `role`).
- Uses a **Redis auth cache** (`user:auth:{userId}`, 5-minute TTL) so high-frequency 5-second rider pings do not query PostgreSQL while still supporting immediate cache invalidation on role changes or revocation.
- All validation, domain, and PostgreSQL errors (`23505`, `23503`, `22P02`, `23514`, `P0001`) map to one consistent JSON shape:
  ```json
  { "success": false, "code": "ERROR_CODE", "message": "Human-readable description" }
  ```

### M2: Order State Machine & Idempotency
- **Idempotency:** `POST /api/orders` requires an `Idempotency-Key` header and stores a SHA-256 `request_hash` with `UNIQUE (customer_id, idempotency_key)`. Exact retries return `200` with the original order; reusing a key with a different payload returns `409 IDEMPOTENCY_CONFLICT`.
- **State Machine:** Enforced both in the service layer (role/ownership checks) and inside PostgreSQL via `trg_validate_order_transition`:
  `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` (with role-gated `CANCELLED` rules).
- Orders cannot transition from `PLACED` to `ACCEPTED` until `payment_status = 'PAID'`.
- Moving an order to `READY` commits PostgreSQL first, then enqueues a `dispatch-order` job in BullMQ—dispatch never runs inside the HTTP request.

### M3: High-Frequency Rider Locations & 60s Offline Detection
- `POST /api/riders/:id/location` writes **zero rows to PostgreSQL**.
- Each 5-second ping executes a single Redis pipeline:
  1. `GEOADD riders:geo <lng> <lat> <riderId>`
  2. `HSET rider:loc:<riderId> lat <lat> lng <lng> updated_at <iso>`
  3. `SET rider:online:<riderId> 1 EX 60`
  4. `SMEMBERS rider:orders:<riderId>`
- Riders silent for 60 seconds automatically lose their `rider:online:{id}` key and are excluded (and lazily pruned from `riders:geo`) during dispatch.
- If the rider has active orders, live coordinates and recalculated ETA are published immediately to `track:order:{orderId}` via Redis Pub/Sub.

### M4: Concurrent-Safe Async Dispatch
- **Dispatch Worker (`dispatch-order`):** Queries nearest online riders via Redis `GEOSEARCH` (expanding radius `5 km → 10 km → 25 km`), filters out unavailable/full/previously-offered riders in PostgreSQL, creates a `PENDING` offer with `expires_at = NOW() + 30s`, and schedules a delayed `offer-timeout` job (`30,000 ms`).
- **Offer Acceptance (`POST /api/riders/:id/offers/:offerId/accept`):** Runs in one PostgreSQL transaction with strict lock ordering (`dispatch_offers → orders → riders`), guaranteeing zero deadlocks, zero double assignments, and zero capacity violations.
- **Database Guards:**
  - Partial unique index `uq_accepted_offer_per_order ON dispatch_offers(order_id) WHERE status = 'ACCEPTED'`
  - `CHECK (active_orders_count >= 0 AND active_orders_count <= capacity)` on `riders`

### M5: Realtime Tracking & Live ETA
- **WebSocket:** `ws://<host>/ws/orders/:id/track?token=<jwt>` (also supports `Authorization: Bearer <jwt>` header)
- **SSE:** `GET /api/orders/:id/track` with `Authorization: Bearer <jwt>`
- On connect, clients immediately receive a `snapshot` event containing current `status`, `rider_id`, `lat`, `lng`, and `eta_seconds`, followed by live `status`, `assigned`, and `location` events streamed from Redis Pub/Sub.
- **ETA Formula:** Haversine distance × `1.3` city road factor ÷ `25 km/h` average speed. Before `PICKED_UP`, includes `rider → restaurant → customer` + 2-minute pickup buffer; after `PICKED_UP`, switches to `rider → customer`.

### M6: Signed & Idempotent Payment Webhook
- `POST /api/payments/webhook` is mounted with `express.raw({ type: 'application/json' })` **before** `express.json()` so HMAC verification runs on exact raw request bytes.
- Verifies `X-Signature: t=<unix_seconds>,v1=<hex>` using `HMAC-SHA256(WEBHOOK_SECRET, "<t>.<raw_body>")` with `crypto.timingSafeEqual` and a 5-minute replay window (`401` on forged or stale signatures).
- Stores `event_id` in `payment_events` (`ON CONFLICT DO NOTHING`) inside the same transaction that sets `payment_status = 'PAID'` and `status = 'ACCEPTED'`. Replayed events safely return `200 { "received": true, "duplicate": true }`.

### M7: Grounded AI Support & Ops Delay Classification
- `POST /api/support/ask` uses Gemini function/tool calling with two read-only, JWT-bound tools:
  - `get_order_snapshot` (real order state, rider online status, live ETA)
  - `get_order_delay_diagnostics` (dispatch offer counts, timeline durations, deterministic `delay_reason`)
- **Ops Delay Classifications:** `ON_TIME`, `PAYMENT_PENDING`, `RESTAURANT_PREP_DELAY`, `NO_RIDER_AVAILABLE`, `RIDER_PICKUP_DELAY`, `RIDER_OFFLINE`, `TRANSIT_DELAY`, `CANCELLED`.
- **Guardrails:** Strict in-scope system prompt, read-only user-bound tools, low-latency config (`temperature: 0`, `thinkingBudget: 0`, 10s timeout), code-level contradiction check against real `status`, and a deterministic grounded fallback if the LLM is unavailable.

### Bonus: Redis Sliding-Window Rate Limiting
- Implemented in `src/middleware/rateLimit.js` using Redis Sorted Sets (`ZREMRANGEBYSCORE` + `ZADD` + `ZCARD` + `EXPIRE` in one pipeline).
- Returns standard `X-RateLimit-Limit` and `X-RateLimit-Remaining` headers and `429 RATE_LIMITED` when exceeded.

---

## API Reference

Interactive OpenAPI 3.0 documentation is served at **`GET /docs`**.

| Method | Endpoint | Auth / Role | Description |
| --- | --- | --- | --- |
| `GET` | `/health` | Public | Verifies PostgreSQL & Redis connectivity |
| `GET` | `/docs` | Public | Interactive Swagger UI OpenAPI docs |
| `POST` | `/api/eval/actors` | Public (`ENABLE_EVAL_HOOKS=true`) | Eval hook: seeds riders, restaurants, customers + JWTs |
| `POST` | `/api/auth/register` | Public | Register `customer`, `restaurant`, or `rider` |
| `POST` | `/api/auth/login` | Public | Authenticate and receive JWT |
| `GET` | `/api/auth/me` | Any authenticated | Current user & role profile |
| `POST` | `/api/orders` | `customer` | Create order idempotently (`Idempotency-Key` header) |
| `GET` | `/api/orders/:id` | Owner / Assigned / `admin` | Get order JSON (`id`, `status`, `total`, timestamps) |
| `POST` | `/api/orders/:id/status` | Role-gated | Legal state transitions (`READY` triggers BullMQ dispatch) |
| `GET` | `/api/orders/:id/track` | Owner / Assigned / `admin` | Live SSE tracking stream (`snapshot`, `status`, `location`) |
| `WS` | `/ws/orders/:id/track` | Owner / Assigned / `admin` | Live WebSocket tracking stream (`?token=<jwt>`) |
| `POST` | `/api/payments/webhook` | `X-Signature` HMAC | Idempotent payment webhook (`payment.succeeded`) |
| `POST` | `/api/riders/:id/location` | `rider` (self) / `admin` | 5-second GPS ping (Redis GEO + 60s online TTL) |
| `GET` | `/api/riders/:id/offers` | `rider` (self) / `admin` | Eval hook: list unexpired `PENDING` offers |
| `POST` | `/api/riders/:id/offers/:offerId/accept` | `rider` (self) / `admin` | Concurrency-safe atomic offer accept |
| `POST` | `/api/support/ask` | Owner / Assigned / `admin` | Grounded AI support + ops `delay_reason` |

---

## Walkthrough Q&A Summary

1. **How do you prevent double assignment and capacity overflow?**
   Offer acceptance runs inside a single PostgreSQL transaction locking `dispatch_offers → orders → riders` in a fixed order (`FOR UPDATE`). Even under parallel bursts, PostgreSQL enforces `uq_accepted_offer_per_order` (`UNIQUE (order_id) WHERE status = 'ACCEPTED'`) and `CHECK (active_orders_count <= capacity)`.
2. **What happens when a rider accepts after the 30-second timeout?**
   The accept transaction checks `status = 'PENDING' AND expires_at > NOW()` under `FOR UPDATE`, immediately rejecting late accepts with `409` even before the delayed BullMQ job executes. Simultaneously, the timeout worker runs `UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = NOW() WHERE id = $1 AND status = 'PENDING'`, ensuring an on-time accept and expiration can never both succeed.
3. **How do high-frequency location writes scale?**
   Location pings never hit PostgreSQL. Auth uses a Redis cache (`user:auth:{id}`), and each 5-second ping runs a single Redis pipeline (`GEOADD`, `HSET`, `SET EX 60`, `SMEMBERS`) with O(log N) geo updates and automatic 60-second offline expiry via Redis TTLs.

---

## Local Setup & Environment Variables

### Environment Variables (`.env`)

| Variable | Required | Example / Default |
| --- | --- | --- |
| `PORT` | No | `3000` |
| `DATABASE_URL` | Yes | `postgres://tomato:tomato_pass@localhost:5432/tomato_db` |
| `REDIS_URL` | Yes | `redis://localhost:6379` |
| `JWT_SECRET` | Yes | Strong random secret |
| `WEBHOOK_SECRET` | Yes | `whsec_aiopen_r2_test` |
| `ENABLE_EVAL_HOOKS` | Eval | `true` |
| `START_WORKER` | No | `true` (`false` if running a separate worker container) |
| `GEMINI_API_KEY` | Optional | Gemini API key for M7 (falls back to grounded summary if unset) |

### Run Locally

```bash
# 1. Start PostgreSQL 16 & Redis 7
docker compose up -d postgres redis

# 2. Install dependencies
npm install

# 3. Start API + WebSocket gateway + BullMQ dispatch worker
node index.js
```

---

## Testing & Load Simulator

With `node index.js` running:

```bash
# G1: Concurrency, capacity & 30s timeout race integration tests
node --test src/test/dispatch.race.test.js

# End-to-end verification (M2/M6 negatives, M5 WS+SSE & ETA, M7 AI support, /docs)
node --test src/test/full.e2e.test.js

# G2: Load simulator (100 moving riders, 200 orders)
node src/scripts/simulate.js

# Exact eval benchmark (100 riders, 300 orders)
ORDER_COUNT=300 node src/scripts/simulate.js
```

### Verified Simulator Results (100 Riders, 200 Orders)

```text
Elapsed time        : 36.2s
Location pings sent : 800
Orders created      : 200/200
Orders marked READY : 200/200
Orders assigned     : 200/200
Orders delivered    : 200/200
Double assignments  : 0
Capacity violations : 0
```