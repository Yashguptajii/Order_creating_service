-- FOOD DELIVERY BACKEND
-- Complete PostgreSQL Database Schema
-- PostgreSQL 15+
-- Modules:
-- M1: Authentication and Roles
-- M2: Order Management
-- M3: Order Lifecycle
-- M4: Rider Dispatch and Batching
-- M5: Surge Management
-- M6: Idempotency and Payments
-- M7: Audit History

-- 0. EXTENSIONS

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. ZONES

CREATE TABLE IF NOT EXISTS zones (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name VARCHAR(100) NOT NULL UNIQUE,
    center_lat DOUBLE PRECISION NOT NULL,
    center_lng DOUBLE PRECISION NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CHECK (center_lat BETWEEN -90 AND 90),
    CHECK (center_lng BETWEEN -180 AND 180)
);
-- 2. USERS

CREATE TABLE users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    email TEXT NOT NULL,

    password_hash TEXT NOT NULL,

    role TEXT NOT NULL
        CHECK (
            role IN (
                'customer',
                'restaurant',
                'rider',
                'admin'
            )
        ),

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CHECK (LENGTH(TRIM(email)) > 0),

    -- Required for composite role-based foreign keys.
    UNIQUE (id, role)
);

-- Case-insensitive email uniqueness.
CREATE UNIQUE INDEX uq_users_email_lower
ON users (LOWER(email));

-- 3. RESTAURANTS

CREATE TABLE restaurants (
    id UUID PRIMARY KEY,

    profile_role TEXT NOT NULL DEFAULT 'restaurant'
        CHECK (profile_role = 'restaurant'),

    name TEXT NOT NULL DEFAULT 'Restaurant',

    lat DOUBLE PRECISION NOT NULL
        CHECK (lat BETWEEN -90 AND 90),

    lng DOUBLE PRECISION NOT NULL
        CHECK (lng BETWEEN -180 AND 180),

    zone_id UUID NOT NULL
        REFERENCES zones(id),

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    -- Ensures the associated user has restaurant role.
    FOREIGN KEY (id, profile_role)
        REFERENCES users(id, role)
        ON DELETE CASCADE
);

CREATE INDEX idx_restaurants_zone
ON restaurants(zone_id);

-- 4. RIDERS

CREATE TABLE riders (
    id UUID PRIMARY KEY,

    profile_role TEXT NOT NULL DEFAULT 'rider'
        CHECK (profile_role = 'rider'),

    capacity INT NOT NULL DEFAULT 2
        CHECK (capacity > 0),

    active_orders_count INT NOT NULL DEFAULT 0,

    is_available BOOLEAN NOT NULL DEFAULT TRUE,

    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CHECK (
        active_orders_count >= 0
        AND active_orders_count <= capacity
    ),

    -- Ensures the associated user has rider role.
    FOREIGN KEY (id, profile_role)
        REFERENCES users(id, role)
        ON DELETE CASCADE
);

-- 5. BATCHES

CREATE TABLE batches (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    rider_id UUID NOT NULL
        REFERENCES riders(id),

    status TEXT NOT NULL DEFAULT 'ACTIVE'
        CHECK (
            status IN (
                'ACTIVE',
                'COMPLETED',
                'CANCELLED'
            )
        ),

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    -- Supports composite FK from orders.
    UNIQUE (id, rider_id)
);

CREATE INDEX idx_batches_rider_active
ON batches(rider_id)
WHERE status = 'ACTIVE';

-- 6. ORDERS
CREATE TABLE orders (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    customer_id UUID NOT NULL,

    -- Internal role discriminator for customer validation.
    customer_role TEXT NOT NULL DEFAULT 'customer'
        CHECK (customer_role = 'customer'),

    restaurant_id UUID NOT NULL
        REFERENCES restaurants(id),

    rider_id UUID
        REFERENCES riders(id),

    batch_id UUID,

    -- Order state machine.
    status TEXT NOT NULL DEFAULT 'PLACED'
        CHECK (
            status IN (
                'PLACED',
                'ACCEPTED',
                'READY',
                'PICKED_UP',
                'DELIVERED',
                'CANCELLED'
            )
        ),

    -- Payment state.
    payment_status TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (
            payment_status IN (
                'PENDING',
                'PAID',
                'FAILED'
            )
        ),

    -- Order item snapshot.
    items JSONB NOT NULL DEFAULT '[]'::jsonb
        CHECK (jsonb_typeof(items) = 'array'),

    total NUMERIC(10, 2) NOT NULL
        CHECK (total >= 0),

    -- Pickup coordinates.
    pickup_lat DOUBLE PRECISION NOT NULL
        CHECK (pickup_lat BETWEEN -90 AND 90),

    pickup_lng DOUBLE PRECISION NOT NULL
        CHECK (pickup_lng BETWEEN -180 AND 180),

    -- Customer drop-off coordinates.
    dropoff_lat DOUBLE PRECISION NOT NULL
        CHECK (dropoff_lat BETWEEN -90 AND 90),

    dropoff_lng DOUBLE PRECISION NOT NULL
        CHECK (dropoff_lng BETWEEN -180 AND 180),

    -- Order creation idempotency.
    idempotency_key TEXT NOT NULL
        CHECK (LENGTH(TRIM(idempotency_key)) > 0),

    request_hash TEXT NOT NULL
        CHECK (LENGTH(TRIM(request_hash)) > 0),

    cancel_reason TEXT,

    -- Batch information.
    route_sequence SMALLINT NOT NULL DEFAULT 1
        CHECK (route_sequence IN (1, 2)),

    -- Surge information.
    zone_id UUID NOT NULL
        REFERENCES zones(id),

    surge_multiplier NUMERIC(4, 2) NOT NULL DEFAULT 1.00
        CHECK (surge_multiplier >= 1.00),

    priority_score NUMERIC(10, 2) NOT NULL DEFAULT 0,

    -- Lifecycle timestamps.
    placed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    accepted_at TIMESTAMPTZ,

    ready_at TIMESTAMPTZ,

    picked_up_at TIMESTAMPTZ,

    delivered_at TIMESTAMPTZ,

    cancelled_at TIMESTAMPTZ,

    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    -- Same customer cannot create duplicate requests
    -- using the same idempotency key.
    UNIQUE (customer_id, idempotency_key),

    -- Customer must actually have customer role.
    FOREIGN KEY (customer_id, customer_role)
        REFERENCES users(id, role),

    -- Batch and rider must belong together.
    FOREIGN KEY (batch_id, rider_id)
        REFERENCES batches(id, rider_id),

    CHECK (
        batch_id IS NULL OR rider_id IS NOT NULL
    ),

    CHECK (
        status NOT IN ('PICKED_UP', 'DELIVERED')
        OR rider_id IS NOT NULL
    ),

    CHECK (
        (status = 'CANCELLED' AND cancelled_at IS NOT NULL)
        OR
        (status <> 'CANCELLED' AND cancelled_at IS NULL)
    )
);

-- 7. DISPATCH OFFERS

CREATE TABLE dispatch_offers (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    order_id UUID NOT NULL
        REFERENCES orders(id)
        ON DELETE CASCADE,

    rider_id UUID NOT NULL
        REFERENCES riders(id),

    status TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (
            status IN (
                'PENDING',
                'ACCEPTED',
                'EXPIRED',
                'REJECTED'
            )
        ),

    offer_type TEXT NOT NULL DEFAULT 'SINGLE'
        CHECK (
            offer_type IN (
                'SINGLE',
                'BATCH_ADDON'
            )
        ),

    attempt_number INT NOT NULL DEFAULT 1
        CHECK (attempt_number > 0),

    expires_at TIMESTAMPTZ NOT NULL,

    responded_at TIMESTAMPTZ,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CHECK (
        (status = 'PENDING' AND responded_at IS NULL)
        OR
        (status <> 'PENDING' AND responded_at IS NOT NULL)
    ),

    CHECK (expires_at > created_at)
);


-- Only one accepted offer per order.
CREATE UNIQUE INDEX uq_accepted_offer_per_order
ON dispatch_offers(order_id)
WHERE status = 'ACCEPTED';


-- Prevent duplicate pending offers to same rider.
CREATE UNIQUE INDEX uq_pending_offer_per_order_rider
ON dispatch_offers(order_id, rider_id)
WHERE status = 'PENDING';


CREATE INDEX idx_offers_rider_pending
ON dispatch_offers(rider_id, expires_at)
WHERE status = 'PENDING';


CREATE INDEX idx_offers_order
ON dispatch_offers(order_id);

-- At most one live offer per order, even with several workers dispatching in parallel.
CREATE UNIQUE INDEX IF NOT EXISTS uq_one_pending_offer_per_order
ON dispatch_offers(order_id)
WHERE status = 'PENDING';

-- 8. PAYMENT EVENTS

CREATE TABLE payment_events (
    event_id TEXT PRIMARY KEY,

    order_id UUID NOT NULL
        REFERENCES orders(id),

    event_type TEXT NOT NULL,

    amount NUMERIC(10, 2) NOT NULL
        CHECK (amount >= 0),

    payload JSONB NOT NULL DEFAULT '{}'::jsonb,

    received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    processed_at TIMESTAMPTZ,

    CHECK (LENGTH(TRIM(event_id)) > 0)
);

CREATE INDEX idx_payment_events_order
ON payment_events(order_id);


-- 9. ORDER EVENTS / AUDIT HISTORY

CREATE TABLE order_events (
    id BIGSERIAL PRIMARY KEY,

    order_id UUID NOT NULL
        REFERENCES orders(id)
        ON DELETE CASCADE,

    event_type TEXT NOT NULL,

    actor_id UUID
        REFERENCES users(id),

    from_status TEXT,

    to_status TEXT,

    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_order_events_timeline
ON order_events(order_id, created_at ASC, id ASC);


-- 10. SURGE EVENTS

CREATE TABLE surge_events (
    id BIGSERIAL PRIMARY KEY,

    zone_id UUID NOT NULL
        REFERENCES zones(id),

    demand_count INT NOT NULL
        CHECK (demand_count >= 0),

    supply_count INT NOT NULL
        CHECK (supply_count >= 0),

    multiplier NUMERIC(4, 2) NOT NULL
        CHECK (multiplier >= 1.00),

    recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_surge_events_zone_time
ON surge_events(zone_id, recorded_at DESC);

-- 11. BATCH SIZE ENFORCEMENT
-- Maximum two orders per batch.

CREATE OR REPLACE FUNCTION enforce_batch_limit()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    existing_count INT;
    current_batch_status TEXT;
BEGIN

    IF NEW.batch_id IS NULL THEN
        RETURN NEW;
    END IF;

    -- Lock the batch row to serialize concurrent additions.
    SELECT status
    INTO current_batch_status
    FROM batches
    WHERE id = NEW.batch_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Batch does not exist';
    END IF;

    IF current_batch_status <> 'ACTIVE' THEN
        RAISE EXCEPTION 'Cannot add orders to an inactive batch';
    END IF;

    SELECT COUNT(*)
    INTO existing_count
    FROM orders
    WHERE batch_id = NEW.batch_id
      AND id <> NEW.id;

    IF existing_count >= 2 THEN
        RAISE EXCEPTION
            'Maximum two orders allowed per batch';
    END IF;

    RETURN NEW;

END;
$$;


CREATE TRIGGER trg_batch_limit
BEFORE INSERT OR UPDATE OF batch_id ON orders
FOR EACH ROW
EXECUTE FUNCTION enforce_batch_limit();


-- Unique route position inside each batch.
CREATE UNIQUE INDEX uq_batch_route_sequence
ON orders(batch_id, route_sequence)
WHERE batch_id IS NOT NULL;

-- 12. ORDER STATE MACHINE

CREATE OR REPLACE FUNCTION validate_order_transition()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN

    -- No transition when status is unchanged.
    IF OLD.status = NEW.status THEN
        NEW.updated_at := NOW();
        RETURN NEW;
    END IF;

    -- PLACED -> ACCEPTED / CANCELLED
    -- ACCEPTED -> READY / CANCELLED
    -- READY -> PICKED_UP / CANCELLED
    -- PICKED_UP -> DELIVERED

    IF NOT (
        (OLD.status = 'PLACED'
            AND NEW.status IN ('ACCEPTED', 'CANCELLED'))

        OR

        (OLD.status = 'ACCEPTED'
            AND NEW.status IN ('READY', 'CANCELLED'))

        OR

        (OLD.status = 'READY'
            AND NEW.status IN ('PICKED_UP', 'CANCELLED'))

        OR

        (OLD.status = 'PICKED_UP'
            AND NEW.status = 'DELIVERED')
    ) THEN

        RAISE EXCEPTION
            'Invalid order transition: % -> %',
            OLD.status,
            NEW.status;

    END IF;

    -- Automatically maintain lifecycle timestamps.
    IF NEW.status = 'ACCEPTED' THEN
        NEW.accepted_at := NOW();

    ELSIF NEW.status = 'READY' THEN
        NEW.ready_at := NOW();

    ELSIF NEW.status = 'PICKED_UP' THEN
        NEW.picked_up_at := NOW();

    ELSIF NEW.status = 'DELIVERED' THEN
        NEW.delivered_at := NOW();

    ELSIF NEW.status = 'CANCELLED' THEN
        NEW.cancelled_at := NOW();

    END IF;

    NEW.updated_at := NOW();

    RETURN NEW;

END;
$$;


CREATE TRIGGER trg_validate_order_transition
BEFORE UPDATE OF status ON orders
FOR EACH ROW
EXECUTE FUNCTION validate_order_transition();

-- 13. AUTOMATIC UPDATED_AT TRIGGER

CREATE OR REPLACE FUNCTION update_modified_timestamp()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN

    NEW.updated_at := NOW();

    RETURN NEW;

END;
$$;

CREATE TRIGGER trg_rider_updated_at
BEFORE UPDATE ON riders
FOR EACH ROW
EXECUTE FUNCTION update_modified_timestamp();

-- Customer order history.
CREATE INDEX idx_orders_customer
ON orders(customer_id, placed_at DESC);

-- Active orders assigned to riders.
CREATE INDEX idx_orders_rider_active
ON orders(rider_id)
WHERE status IN ('READY', 'PICKED_UP');

-- Ready orders awaiting dispatch.
CREATE INDEX idx_orders_dispatch_priority
ON orders(priority_score DESC, ready_at ASC)
WHERE status = 'READY'
AND rider_id IS NULL;

-- Batch lookup.
CREATE INDEX idx_orders_batch
ON orders(batch_id)
WHERE batch_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower_unique
ON users (LOWER(email));