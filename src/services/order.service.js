const crypto = require('crypto');
const { pool, withTransaction } = require('../config/db.js');
const { redis } = require('../config/redis.js');
const AppError = require('../utils/Apperror.js');
const { enqueueOrderDispatch } = require('../queue/dispatch.queue.js');
const { safeZoneSurge } = require('./surge.service.js');
const { syncOrderTracking } = require('./tracking.service.js');

function formatOrder(row) {
    return {
        id: row.id,
        customer_id: row.customer_id,
        restaurant_id: row.restaurant_id,
        rider_id: row.rider_id,
        batch_id: row.batch_id,
        route_sequence: row.batch_id ? Number(row.route_sequence) : null,
        status: row.status,
        payment_status: row.payment_status,
        items: row.items,
        total: Number(row.total),
        pickup_lat: row.pickup_lat,
        pickup_lng: row.pickup_lng,
        dropoff_lat: row.dropoff_lat,
        dropoff_lng: row.dropoff_lng,
        zone_id: row.zone_id,
        surge_multiplier: Number(row.surge_multiplier),
        cancel_reason: row.cancel_reason,
        placed_at: row.placed_at,
        accepted_at: row.accepted_at,
        ready_at: row.ready_at,
        picked_up_at: row.picked_up_at,
        delivered_at: row.delivered_at,
        cancelled_at: row.cancelled_at,
        updated_at: row.updated_at,
    };
}

function computeTotal(items, explicitTotal) {
    if (explicitTotal !== undefined) {
        return Number(explicitTotal.toFixed(2));
    }
    const sum = items.reduce((acc, item) => {
        const price = Number(item.price || 0);
        const qty = Number(item.quantity ?? item.qty ?? 1);
        return acc + price * qty;
    }, 0);
    return Number(sum.toFixed(2));
}

function canonicalStringify(value) {
    if (Array.isArray(value)) {
        return `[${value.map(canonicalStringify).join(',')}]`;
    }
    if (value !== null && typeof value === 'object') {
        const sortedKeys = Object.keys(value).sort();
        return `{${sortedKeys
            .map((k) => `${JSON.stringify(k)}:${canonicalStringify(value[k])}`)
            .join(',')}}`;
    }
    return JSON.stringify(value);
}

function hashOrderRequest(payload) {
    return crypto
        .createHash('sha256')
        .update(canonicalStringify(payload))
        .digest('hex');
}

async function createOrder(customerId, idempotencyKey, data) {
    if (!idempotencyKey || !idempotencyKey.trim()) {
        throw new AppError(400, 'Idempotency-Key header is required', 'MISSING_IDEMPOTENCY_KEY');
    }

    const key = idempotencyKey.trim();

    // When every item is priced, a client-supplied total has to match the items.
    const totalMismatch =
        data.total !== undefined &&
        data.items.length > 0 &&
        data.items.every((i) => i.price !== undefined) &&
        Math.abs(computeTotal(data.items) - data.total) > 0.01;

    const total = computeTotal(data.items, data.total);
    const requestHash = hashOrderRequest({
        restaurant_id: data.restaurant_id,
        items: data.items,
        total,
        dropoff_lat: data.dropoff_lat,
        dropoff_lng: data.dropoff_lng,
    });

    const zoneRow = await pool.query(`SELECT zone_id FROM restaurants WHERE id = $1`, [data.restaurant_id]);
    const surge = zoneRow.rowCount
        ? await safeZoneSurge(zoneRow.rows[0].zone_id, { record: true })
        : { multiplier: 1 };

    return withTransaction(async (client) => {
        const restResult = await client.query(
            `SELECT id, lat, lng, zone_id FROM restaurants WHERE id = $1`,
            [data.restaurant_id]
        );

        if (restResult.rowCount === 0) {
            throw new AppError(404, 'Restaurant not found', 'RESTAURANT_NOT_FOUND');
        }

        const restaurant = restResult.rows[0];

        // A reused key with a changed body must still answer 409, so only new orders are checked.
        if (totalMismatch) {
            const seen = await client.query(
                `SELECT id FROM orders WHERE customer_id = $1 AND idempotency_key = $2`,
                [customerId, key]
            );
            if (seen.rowCount === 0) {
                throw new AppError(400, 'total does not match the sum of the items', 'TOTAL_MISMATCH');
            }
        }

        const insertResult = await client.query(
            `
        INSERT INTO orders (
          customer_id,
          restaurant_id,
          status,
          payment_status,
          items,
          total,
          pickup_lat,
          pickup_lng,
          dropoff_lat,
          dropoff_lng,
          idempotency_key,
          request_hash,
          zone_id,
          surge_multiplier
        )
        VALUES ($1, $2, 'PLACED', 'PENDING', $3::jsonb, $4, $5, $6, $7, $8, $9, $10, $11, $12)
        ON CONFLICT (customer_id, idempotency_key) DO NOTHING
        RETURNING *
      `,
            [
                customerId,
                restaurant.id,
                JSON.stringify(data.items),
                total,
                restaurant.lat,
                restaurant.lng,
                data.dropoff_lat,
                data.dropoff_lng,
                key,
                requestHash,
                restaurant.zone_id,
                surge.multiplier,
            ]
        );

        if (insertResult.rowCount === 1) {
            const order = insertResult.rows[0];

            await client.query(
                `
          INSERT INTO order_events (order_id, event_type, actor_id, to_status, metadata)
          VALUES ($1, 'ORDER_PLACED', $2, 'PLACED', $3::jsonb)
        `,
                [order.id, customerId, JSON.stringify({ total })]
            );

            return { order: formatOrder(order), created: true };
        }

        // Idempotent retry: fetch existing order and verify request_hash
        const existingResult = await client.query(
            `
        SELECT *
        FROM orders
        WHERE customer_id = $1 AND idempotency_key = $2
      `,
            [customerId, key]
        );

        const existing = existingResult.rows[0];
        if (existing.request_hash !== requestHash) {
            throw new AppError(
                409,
                'Idempotency-Key was already used with a different request body',
                'IDEMPOTENCY_CONFLICT'
            );
        }

        return { order: formatOrder(existing), created: false };
    });
}

async function getOrderById(orderId, user) {
    const result = await pool.query(`SELECT * FROM orders WHERE id = $1`, [orderId]);

    if (result.rowCount === 0) {
        throw new AppError(404, 'Order not found', 'ORDER_NOT_FOUND');
    }

    const order = result.rows[0];
    const isAllowed =
        user.role === 'admin' ||
        order.customer_id === user.id ||
        order.restaurant_id === user.id ||
        order.rider_id === user.id;

    if (!isAllowed) {
        throw new AppError(403, 'You do not have access to this order', 'FORBIDDEN');
    }

    return formatOrder(order);
}

async function updateOrderStatus(orderId, nextStatus, cancelReason, user) {
    const txResult = await withTransaction(async (client) => {
        const orderResult = await client.query(
            `SELECT * FROM orders WHERE id = $1 FOR UPDATE`,
            [orderId]
        );

        if (orderResult.rowCount === 0) {
            throw new AppError(404, 'Order not found', 'ORDER_NOT_FOUND');
        }

        const order = orderResult.rows[0];

        // Role & ownership checks per target state
        if (nextStatus === 'ACCEPTED') {
            if (user.role !== 'admin' && !(user.role === 'restaurant' && order.restaurant_id === user.id)) {
                throw new AppError(403, 'Only the restaurant or admin can accept an order', 'FORBIDDEN');
            }
            if (order.payment_status !== 'PAID') {
                throw new AppError(
                    409,
                    'Order cannot be accepted until payment succeeds',
                    'PAYMENT_REQUIRED'
                );
            }
        } else if (nextStatus === 'READY') {
            if (user.role !== 'admin' && !(user.role === 'restaurant' && order.restaurant_id === user.id)) {
                throw new AppError(403, 'Only the restaurant or admin can mark an order READY', 'FORBIDDEN');
            }
        } else if (nextStatus === 'PICKED_UP' || nextStatus === 'DELIVERED') {
            if (user.role !== 'admin' && !(user.role === 'rider' && order.rider_id === user.id)) {
                throw new AppError(403, 'Only the assigned rider or admin can perform this transition', 'FORBIDDEN');
            }
        } else if (nextStatus === 'CANCELLED') {
            const isCustomerOwner = user.role === 'customer' && order.customer_id === user.id;
            const isRestaurantOwner = user.role === 'restaurant' && order.restaurant_id === user.id;

            if (user.role === 'admin') {
                // Admin may cancel any non-delivered order (trigger blocks DELIVERED -> CANCELLED)
            } else if (isCustomerOwner || isRestaurantOwner) {
                if (!['PLACED', 'ACCEPTED'].includes(order.status)) {
                    throw new AppError(
                        409,
                        `Cannot cancel order once it is ${order.status}`,
                        'CANCELLATION_NOT_ALLOWED'
                    );
                }
            } else {
                throw new AppError(403, 'You do not have permission to cancel this order', 'FORBIDDEN');
            }
        }

        // Repeating a status must not re-run side effects (such as freeing rider capacity again).
        if (order.status === nextStatus) {
            // The payment webhook already accepts paid orders, so the restaurant's ACCEPTED call succeeds.
            if (nextStatus === 'ACCEPTED') {
                return { order: formatOrder(order), releasedRiderId: null, unchanged: true };
            }
            throw new AppError(409, `Order is already ${order.status}`, 'INVALID_STATE');
        }

        // DB trigger trg_validate_order_transition enforces legal state transitions & timestamps
        const updateResult = await client.query(
            `
        UPDATE orders
        SET status = $1,
            cancel_reason = COALESCE($2, cancel_reason)
        WHERE id = $3
        RETURNING *
      `,
            [nextStatus, cancelReason || null, orderId]
        );

        const updated = updateResult.rows[0];
        let releasedRiderId = null;

        // Free rider capacity when a rider's order finishes or cancels
        if ((nextStatus === 'DELIVERED' || nextStatus === 'CANCELLED') && order.rider_id) {
            await client.query(`SELECT id FROM riders WHERE id = $1 FOR UPDATE`, [order.rider_id]);
            await client.query(
                `
          UPDATE riders
          SET active_orders_count = GREATEST(active_orders_count - 1, 0)
          WHERE id = $1
        `,
                [order.rider_id]
            );
            releasedRiderId = order.rider_id;

            if (order.batch_id) {
                const remaining = await client.query(
                    `
            SELECT COUNT(*)::int AS cnt
            FROM orders
            WHERE batch_id = $1 AND status NOT IN ('DELIVERED', 'CANCELLED')
          `,
                    [order.batch_id]
                );
                if (remaining.rows[0].cnt === 0) {
                    await client.query(
                        `UPDATE batches SET status = 'COMPLETED' WHERE id = $1`,
                        [order.batch_id]
                    );
                }
            }
        }

        await client.query(
            `
        INSERT INTO order_events (order_id, event_type, actor_id, from_status, to_status, metadata)
        VALUES ($1, 'STATUS_CHANGED', $2, $3, $4, $5::jsonb)
      `,
            [
                orderId,
                user.id,
                order.status,
                nextStatus,
                JSON.stringify(cancelReason ? { cancel_reason: cancelReason } : {}),
            ]
        );

        return {
            order: formatOrder(updated),
            releasedRiderId,
        };
    });

    if (txResult.unchanged) return txResult.order;

    // Post-commit side effects (never inside the Postgres transaction)
    const updatedOrder = txResult.order;
    if (nextStatus === 'READY') {
        // Surge-aware dispatch: orders in busy zones are served first when riders are scarce.
        const surge = await safeZoneSurge(updatedOrder.zone_id);
        await pool.query(`UPDATE orders SET priority_score = $1 WHERE id = $2`, [
            (surge.multiplier - 1) * 10,
            updatedOrder.id,
        ]);
        try {
            await enqueueOrderDispatch(updatedOrder.id);
        } catch (err) {
            console.error('[Orders] enqueue failed, the sweeper will retry:', err.message);
        }
    }

    if (nextStatus === 'DELIVERED' || nextStatus === 'CANCELLED') {
        await pool.query(
            `UPDATE dispatch_offers SET status = 'REJECTED', responded_at = NOW()
             WHERE order_id = $1 AND status = 'PENDING'`,
            [updatedOrder.id]
        );
    }

    await syncOrderTracking(updatedOrder.id);

    await redis.publish(
        `track:order:${updatedOrder.id}`,
        JSON.stringify({
            type: 'status',
            order_id: updatedOrder.id,
            status: updatedOrder.status,
            rider_id: updatedOrder.rider_id,
            updated_at: updatedOrder.updated_at,
        })
    );

    return txResult.order;
}

module.exports = {
    createOrder,
    getOrderById,
    updateOrderStatus,
    formatOrder,
};