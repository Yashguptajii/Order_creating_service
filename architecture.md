# Tomato Live Architecture

Tomato Live is an order dispatch and live tracking backend designed for 50,000 daily orders in a single city. It runs as one Node.js deployable with clearly separated modules for HTTP APIs, asynchronous queue-driven dispatch, high-frequency geolocation ingestion, realtime WebSocket/SSE tracking, signed payment webhooks, and tool-grounded AI support.

## System Topology

```mermaid
flowchart LR
    Clients["Customers, Restaurants, Riders, Ops"] --> API["Express HTTP API (src/app.js)"]
    Clients --> WS["Realtime Gateway (WS + SSE)"]
    Pay["Payment Provider Webhook"] --> API

    API --> PG["PostgreSQL 16 (Source of Truth)"]
    API --> Redis["Redis 7 (GEO, Pub/Sub, BullMQ, Rate Limit, Cache)"]

    Redis --> Worker["BullMQ Dispatch Worker + 3s Sweeper"]
    Worker --> PG
    Worker --> Redis

    Redis --> WS
    API --> Gemini["Gemini 2.5 Flash (Tool-Grounded Support)"]
```

The process entry point (`index.js`) boots the Express HTTP server, attaches the WebSocket upgrade handler (`attachTrackingWebSocket`), and starts the BullMQ worker (`startDispatchWorker`) when `START_WORKER !== 'false'`. In production on Render, `Dockerfile` runs `node src/scripts/init-db.js && exec node index.js` so the database schema and dispatch guard indexes are initialized safely under a PostgreSQL advisory lock (`pg_advisory_lock(424242)`) before traffic is served.

## Module Layout

| Layer | Files | Responsibility |
| :--- | :--- | :--- |
| Entry & App | `index.js`, `src/app.js` | HTTP server, WebSocket attachment, worker boot, graceful shutdown, OpenAPI `/docs`, centralized error handling |
| Config & Bootstrap | `src/config/db.js`, `src/config/redis.js`, `src/scripts/init-db.js` | PostgreSQL pool and transaction helper, Redis clients (`redis`, `redisSub`, `bullConnection`), idempotent schema bootstrap |
| Middleware | `src/middleware/auth.validation.js`, `src/middleware/rateLimit.js`, `src/middleware/*.validator.js` | JWT verification with Redis auth cache (5-minute TTL), RBAC (`customer`, `restaurant`, `rider`, `admin`), Zod validation, per-user Redis sliding-window rate limiting |
| Order & Payment | `src/routes/order.route.js`, `src/services/order.service.js`, `src/routes/payment.route.js`, `src/services/payment.service.js` | Idempotent order creation, state transitions, raw-body HMAC-SHA256 webhook verification, idempotent payment processing |
| Location & Tracking | `src/services/location.service.js`, `src/services/tracking.service.js`, `src/realtime/tracking.hub.js`, `src/realtime/ws.server.js` | 5-second Redis GEO ping ingestion, 60-second offline TTL, live ETA computation, Redis Pub/Sub fan-out to SSE and WebSocket clients |
| Async Dispatch | `src/queue/dispatch.queue.js`, `src/worker/dispatch.worker.js`, `src/services/dispatch.service.js` | BullMQ `dispatch` queue, nearest-rider matching, 30-second offer expiry, 3-second recovery sweeper, race-safe offer acceptance |
| Bonus Modules | `src/utils/batching.js`, `src/services/surge.service.js`, `src/routes/ops.route.js` | 2-order route batching, zone demand/supply surge multiplier, admin ops delay and surge views |
| AI Support | `src/routes/support.route.js`, `src/services/support.service.js` | Tool-calling Gemini 2.5 Flash support (`POST /api/support/ask`), ungrounded-claim guardrail, ops delay classification |
| Eval & Verification | `src/routes/eval.route.js`, `src/services/eval.service.js`, `src/test/*.test.js`, `src/scripts/simulate.js` | Env-flagged `POST /api/eval/actors`, dispatch race tests, full E2E tests, 100-rider/300-order simulator |

## Core Flows and Invariants

### 1. Authentication, Validation, and Rate Limiting (M1 + Bonus)

- **JWT & RBAC:** Tokens are signed with `JWT_SECRET` (`issuer: 'food-delivery-api'`, `audience: 'food-delivery-client'`, default 24-hour expiry). `authenticate` caches user auth records in Redis (`user:auth:{userId}`, 5-minute TTL) so 5-second rider pings avoid PostgreSQL reads while preserving fast invalidation.
- **Consistent Error Contract:** Every operational, Zod validation, malformed JSON (`400 INVALID_JSON`), oversized payload (`413 PAYLOAD_TOO_LARGE`), and PostgreSQL constraint error (`23505` -> `409`, `23503`/`22P02` -> `400`, `23514`/`P0001` -> `409`) returns `{ success: false, code, message }`.
- **Per-User Sliding-Window Rate Limiting:** `src/middleware/rateLimit.js` keys authenticated requests by verified JWT subject (`u:<userId>`) and falls back to `ip:<req.ip>` (with `app.set('trust proxy', 1)`) for anonymous or invalid-token traffic. Limits are enforced via a Redis sorted-set pipeline (`ZREMRANGEBYSCORE`, `ZADD`, `ZCARD`, `EXPIRE`).

### 2. Order State Machine and Idempotency (M2 & M6)

- **Legal Transitions:** `PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED`, with cancellation allowed only from `PLACED`, `ACCEPTED`, or `READY` (releasing rider capacity when a rider was already assigned). Transitions are enforced in both service logic and the PostgreSQL `trg_validate_order_transition` trigger.
- **Idempotent Creation:** `POST /api/orders` requires an `Idempotency-Key` header. PostgreSQL enforces `UNIQUE (customer_id, idempotency_key)` and compares `request_hash` so retries with the same payload return the original order while conflicting payloads are rejected.
- **Signed Payment Webhooks:** `/api/payments` is mounted before `express.json()` so `POST /api/payments/webhook` receives the raw request buffer. It verifies `X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>` in constant time, inserts `event_id` into `payment_events` for idempotency, and transitions the order from `PLACED` to `ACCEPTED` only after `payment.succeeded`.

### 3. High-Frequency Rider Locations (M3)

- **Write Path:** `POST /api/riders/:id/location` executes a single Redis pipeline: `GEOADD riders:geo <lng> <lat> <riderId>`, `HSET` of latest coordinates/timestamp, and `SET` of a freshness key with a 60-second `EX` TTL. PostgreSQL is never touched during location pings.
- **Offline Detection:** During `GEOSEARCH` nearest-rider queries, `location.service.js` checks each candidate's freshness key in a pipeline. Riders silent for more than 60 seconds have expired keys and are lazily evicted from `riders:geo`.

### 4. Concurrency-Safe Asynchronous Dispatch (M4)

When a restaurant marks an order `READY`, the HTTP handler commits the status update, calls `enqueueOrderDispatch(orderId)` on the BullMQ `dispatch` queue, and returns immediately—dispatch never runs inside the HTTP request.

The background worker (`concurrency: 10`) executes `dispatchOrder`:

1. Queries nearby online riders via Redis `GEOSEARCH` across expanding radii (`5 km`, `10 km`, `25 km`), filtering out riders in post-expiry cooldown (`60 s`) and preferring compatible batch riders when available.
2. Opens a PostgreSQL transaction using strict lock ordering (`orders -> riders`):
   - Locks the order row (`SELECT ... FROM orders WHERE id = $1 FOR UPDATE`) and confirms `status = 'READY' AND rider_id IS NULL`.
   - Locks the chosen rider row (`SELECT ... FROM riders WHERE id = $1 FOR UPDATE`).
   - Runs a separate `SELECT COUNT(*)::int` query on `dispatch_offers` **after** holding the rider lock so PostgreSQL `READ COMMITTED` takes a fresh snapshot and sees any offer just committed by a concurrent worker.
   - Inserts the `PENDING` offer with `expires_at = NOW() + INTERVAL '30 seconds'` and logs `OFFER_SENT` in `order_events`.
3. Schedules a delayed BullMQ `offer-timeout` job (`delay: 30000 ms`). If the offer is still `PENDING` after 30 seconds, `expireOffer` marks it `EXPIRED` and re-enqueues `dispatch-order`.
4. A 3-second sweeper (`sweepDispatch`) acts as a safety net for overdue offers and waiting `READY` orders, prioritizing by `priority_score + minutes_waited` so surge orders move first without starving older orders.

**Offer Acceptance (`acceptOffer`) Lock Order:** `dispatch_offers -> orders -> riders` (strictly compatible with `dispatchOrder`'s `orders -> riders` to eliminate deadlocks). Database invariants provide a second layer of protection:

| Guard | Mechanism | Guarantee |
| :--- | :--- | :--- |
| One pending offer per order | `uq_one_pending_offer_per_order` partial unique index (`WHERE status = 'PENDING'`) | Prevents simultaneous competing offers for one order |
| One accepted offer per order | `uq_accepted_offer_per_order` partial unique index (`WHERE status = 'ACCEPTED'`) | Guarantees zero double assignment |
| Rider capacity bound | `CHECK (active_orders_count >= 0 AND active_orders_count <= capacity)` | Guarantees a rider never exceeds carry capacity |
| Batch size bound | `trg_batch_limit` trigger on `orders` | Caps batched routes at 2 orders |

### 5. Live Customer Tracking (M5)

Customers subscribe via either WebSocket (`/ws/orders/:id/track?token=<jwt>`) or Server-Sent Events (`GET /api/orders/:id/track`). On connect, the gateway verifies order ownership and emits an initial `snapshot` with current status, rider coordinates, and ETA. Subsequent status changes, rider assignments, and 5-second location pings publish JSON payloads to Redis Pub/Sub channel `track:order:<orderId>`, which fans out live events to all connected sockets and SSE streams. Route coordinates and batch stop-1 waypoints are cached in Redis (`tracking.service.js`) so ETA recalculation on every 5-second ping stays off PostgreSQL.

### 6. Grounded AI Support and Ops Classification (M7)

`POST /api/support/ask` verifies order ownership, loads the real order snapshot and deterministic delay diagnostics (`ON_TIME`, `RIDER_OFFLINE`, `DISPATCH_DELAY`, `PREP_DELAY`, etc.), and calls `gemini-2.5-flash` with `toolConfig.functionCallingConfig.mode = 'ANY'` on turn 1 so the model must invoke `get_order_snapshot` and/or `get_order_delay_diagnostics` before answering. A post-generation check rejects any response that contradicts verified order status and falls back to a deterministic grounded response if the LLM errors or hallucinates. Admins can inspect city-wide in-flight delays and zone surge via `GET /api/ops/delays` and `GET /api/ops/surge`.

### 7. Bonus: Route Batching and Surge-Aware Assignment

- **2-Order Route Batching (`src/utils/batching.js`):** When a rider already holds one `READY` order and has remaining capacity, compatible nearby orders (close pickup and aligned drop-off within the detour threshold) are offered as `BATCH_ADDON` and linked under `batches` with ordered `route_sequence` stops (1 and 2). Stop-2 customers receive a two-leg ETA accounting for Stop 1.
- **Surge-Aware Priority (`src/services/surge.service.js`):** Zone demand (unassigned `ACCEPTED`/`READY` orders) vs. nearby free rider supply produces a cached surge multiplier (10-second Redis TTL) that boosts dispatch priority and widens batching tolerance without altering the customer's billed order total.

## Walkthrough Reference

1. **How double assignment and capacity overflow are prevented:** `acceptOffer` locks `dispatch_offers`, `orders`, and `riders` in a fixed deadlock-free order inside one PostgreSQL transaction, verifying offer status/expiry, unassigned order state, and `active_orders_count < capacity`. Partial unique indexes (`uq_accepted_offer_per_order`, `uq_one_pending_offer_per_order`) and the `CHECK (active_orders_count <= capacity)` constraint enforce the same invariants at the storage layer.
2. **What happens on a late accept after the 30-second timeout:** Even if the delayed BullMQ `offer-timeout` job has not yet flipped the row to `EXPIRED`, `acceptOffer` explicitly checks `new Date(offer.expires_at) <= new Date()` inside the locked transaction and rejects with `409 OFFER_EXPIRED`. Once expired, `expireOffer` (or the 3-second sweeper) re-enqueues dispatch to offer the order to the next nearest available rider.
3. **How 5-second rider location pings scale:** Pings bypass PostgreSQL completely and write to Redis in a single pipelined round trip (`GEOADD` + `HSET` + `SET EX 60`), while auth lookups hit the 5-minute Redis user cache and ETA recalculation reads cached order coordinates from Redis—keeping database load constant regardless of ping frequency.
