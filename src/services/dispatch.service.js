const { pool, withTransaction } = require('../config/db.js');
const { redis } = require('../config/redis.js');
const AppError = require('../utils/Apperror.js');
const { findNearestOnlineRiders } = require('./location.service.js');
const { enqueueOrderDispatch, enqueueOfferTimeout } = require('../queue/dispatch.queue.js');
const { formatOrder } = require('./order.service.js');
const { syncOrderTracking } = require('./tracking.service.js');
const { isBatchCompatible, planRoute, PICKUP_RADIUS_KM } = require('../utils/batching.js');

const SEARCH_RADII_KM = [5, 10, 25];
const MAX_CANDIDATES = 2000;
const OFFER_TIMEOUT_MS = 30000;
const REOFFER_COOLDOWN_MS = 60000;
const SWEEP_BATCH = 500;

// Riders already heading to the same pickup with one order that can share a route with this one.
async function findBatchRiders(order) {
  const delta = PICKUP_RADIUS_KM / 100; // generous bounding box in degrees; exact distance is checked below
  const box = [order.pickup_lat - delta, order.pickup_lat + delta, order.pickup_lng - delta, order.pickup_lng + delta];

  const assigned = await pool.query(
    `SELECT rider_id, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, surge_multiplier FROM orders
     WHERE status = 'READY' AND rider_id IS NOT NULL AND batch_id IS NULL
       AND pickup_lat BETWEEN $1 AND $2 AND pickup_lng BETWEEN $3 AND $4`,
    box
  );
  const offered = await pool.query(
    `SELECT f.rider_id, o.pickup_lat, o.pickup_lng, o.dropoff_lat, o.dropoff_lng, o.surge_multiplier
     FROM dispatch_offers f JOIN orders o ON o.id = f.order_id
     WHERE f.status = 'PENDING' AND f.expires_at > NOW() AND o.status = 'READY' AND o.rider_id IS NULL
       AND o.id <> $5 AND o.pickup_lat BETWEEN $1 AND $2 AND o.pickup_lng BETWEEN $3 AND $4`,
    [...box, order.id]
  );

  return new Set(
    [...assigned.rows, ...offered.rows].filter((p) => isBatchCompatible(order, p)).map((p) => p.rider_id)
  );
}

// Runs only in the worker, never inside an HTTP request.
async function dispatchOrder(orderId) {
  const orderRes = await pool.query(`SELECT * FROM orders WHERE id = $1`, [orderId]);
  if (orderRes.rowCount === 0) return { status: 'order_not_found' };

  const order = orderRes.rows[0];
  if (order.status !== 'READY' || order.rider_id !== null) return { status: 'not_eligible' };

  const offers = await pool.query(
    `SELECT rider_id, status, expires_at, responded_at FROM dispatch_offers WHERE order_id = $1`,
    [orderId]
  );
  if (offers.rows.some((o) => o.status === 'PENDING')) return { status: 'offer_already_pending' };

  // A rider who let an offer lapse is skipped for a while, then may be asked again.
  const offeredBefore = new Set(offers.rows.map((o) => o.rider_id));
  const coolingDown = new Set(
    offers.rows
      .filter((o) => Date.now() - new Date(o.responded_at).getTime() < REOFFER_COOLDOWN_MS)
      .map((o) => o.rider_id)
  );
  const attempt = offers.rows.length + 1;
  const batchRiders = await findBatchRiders(order);

  let chosenRiderId = null;
  for (const radiusKm of SEARCH_RADII_KM) {
    const nearby = await findNearestOnlineRiders(order.pickup_lat, order.pickup_lng, radiusKm, MAX_CANDIDATES);
    const candidateIds = nearby.map((r) => r.riderId).filter((id) => !coolingDown.has(id));
    if (candidateIds.length === 0) continue;

    // Unanswered offers count against capacity, so one rider is not flooded.
    const eligibleRes = await pool.query(
      `SELECT r.id FROM riders r
       WHERE r.id = ANY($1::uuid[])
         AND r.is_available = TRUE
         AND r.active_orders_count + (
               SELECT COUNT(*) FROM dispatch_offers f
               WHERE f.rider_id = r.id AND f.status = 'PENDING' AND f.expires_at > NOW()
             ) < r.capacity`,
      [candidateIds]
    );
    const eligible = new Set(eligibleRes.rows.map((r) => r.id));
    const ranked = candidateIds.filter((id) => eligible.has(id)); // nearest first
    const fresh = ranked.filter((id) => !offeredBefore.has(id));
    const choices = fresh.length > 0 ? fresh : ranked;
    chosenRiderId = choices.find((id) => batchRiders.has(id)) || choices[0] || null;
    if (chosenRiderId) break;
  }

  // Nothing free right now: the sweeper keeps retrying, so the order is never abandoned.
  if (!chosenRiderId) return { status: 'waiting_for_rider' };

  const offerType = batchRiders.has(chosenRiderId) ? 'BATCH_ADDON' : 'SINGLE';
  let createdOffer;
  try {
    createdOffer = await withTransaction(async (client) => {
      const locked = await client.query(`SELECT status, rider_id FROM orders WHERE id = $1 FOR UPDATE`, [orderId]);
      if (locked.rowCount === 0 || locked.rows[0].status !== 'READY' || locked.rows[0].rider_id !== null) {
        return null;
      }

      // 1. Lock the rider row first (strict lock order: orders -> riders)
      const riderLock = await client.query(
        `SELECT is_available, capacity, active_orders_count
         FROM riders
         WHERE id = $1
         FOR UPDATE`,
        [chosenRiderId]
      );
      if (riderLock.rowCount === 0 || !riderLock.rows[0].is_available) {
        return null;
      }

      // 2. Fresh query AFTER holding the lock so READ COMMITTED sees newly committed offers
      const pendingRes = await client.query(
        `SELECT COUNT(*)::int AS pending_count
         FROM dispatch_offers
         WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > NOW()`,
        [chosenRiderId]
      );
      if (riderLock.rows[0].active_orders_count + pendingRes.rows[0].pending_count >= riderLock.rows[0].capacity) {
        return null;
      }

      const offerRes = await client.query(
        `INSERT INTO dispatch_offers (order_id, rider_id, status, offer_type, attempt_number, expires_at)
         VALUES ($1, $2, 'PENDING', $3, $4, NOW() + INTERVAL '30 seconds')
         RETURNING id, order_id, rider_id, expires_at`,
        [orderId, chosenRiderId, offerType, attempt]
      );
      await client.query(
        `INSERT INTO order_events (order_id, event_type, actor_id, metadata)
         VALUES ($1, 'OFFER_SENT', $2, $3::jsonb)`,
        [orderId, chosenRiderId, JSON.stringify({ offer_id: offerRes.rows[0].id, attempt, offer_type: offerType })]
      );
      return offerRes.rows[0];
    });
  } catch (err) {
    // Unique index: another worker offered this order first.
    if (err.code === '23505') return { status: 'offer_already_pending' };
    throw err;
  }

  if (!createdOffer) return { status: 'waiting_for_rider' };

  await enqueueOfferTimeout(createdOffer.id, orderId, attempt, OFFER_TIMEOUT_MS);
  return { status: 'offered', offer_id: createdOffer.id, rider_id: createdOffer.rider_id, offer_type: offerType };
}

async function expireOffer(offerId, orderId, attempt = 1) {
  const expired = await withTransaction(async (client) => {
    const res = await client.query(
      `UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = NOW()
       WHERE id = $1 AND status = 'PENDING'
       RETURNING id, order_id, rider_id`,
      [offerId]
    );
    if (res.rowCount === 0) return null;

    await client.query(
      `INSERT INTO order_events (order_id, event_type, actor_id, metadata)
       VALUES ($1, 'OFFER_EXPIRED', $2, $3::jsonb)`,
      [orderId, res.rows[0].rider_id, JSON.stringify({ offer_id: offerId, attempt })]
    );
    return res.rows[0];
  });

  if (!expired) return { expired: false };

  await enqueueOrderDispatch(orderId, attempt + 1);
  return { expired: true, order_id: orderId };
}

// Safety net for lost jobs and for orders that found no rider. Surging and long-waiting orders go first.
async function sweepDispatch() {
  const overdue = await pool.query(
    `SELECT id, order_id, attempt_number FROM dispatch_offers
     WHERE status = 'PENDING' AND expires_at < NOW() - INTERVAL '2 seconds'`
  );
  for (const offer of overdue.rows) await expireOffer(offer.id, offer.order_id, offer.attempt_number);

  const waiting = await pool.query(
    `SELECT id, priority_score, ready_at FROM orders
     WHERE status = 'READY' AND rider_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM dispatch_offers f WHERE f.order_id = orders.id AND f.status = 'PENDING')`
  );
  // score = surge boost + minutes waited, so nothing starves
  const score = (o) => Number(o.priority_score) + (Date.now() - new Date(o.ready_at).getTime()) / 60000;
  const ordered = waiting.rows.sort((a, b) => score(b) - score(a)).slice(0, SWEEP_BATCH);

  for (const order of ordered) {
    try {
      await dispatchOrder(order.id);
    } catch (err) {
      console.error(`[Sweeper] dispatch failed for ${order.id}:`, err.message);
    }
  }
  return { expired: overdue.rowCount, checked: ordered.length };
}

async function getPendingOffersForRider(riderId) {
  const { rows } = await pool.query(
    `SELECT f.id AS offer_id, f.order_id, f.offer_type, f.expires_at
     FROM dispatch_offers f JOIN orders o ON o.id = f.order_id
     WHERE f.rider_id = $1 AND f.status = 'PENDING' AND f.expires_at > NOW()
       AND o.status = 'READY' AND o.rider_id IS NULL
     ORDER BY f.created_at ASC`,
    [riderId]
  );
  return { offers: rows };
}

// Lock order: offer -> order -> rider. The batch partner is taken with SKIP LOCKED, so it never waits.
async function acceptOffer(riderId, offerId) {
  const result = await withTransaction(async (client) => {
    const offerRes = await client.query(
      `SELECT * FROM dispatch_offers WHERE id = $1 AND rider_id = $2 FOR UPDATE`,
      [offerId, riderId]
    );
    if (offerRes.rowCount === 0) throw new AppError(404, 'Offer not found', 'OFFER_NOT_FOUND');

    const offer = offerRes.rows[0];
    if (offer.status !== 'PENDING') {
      throw new AppError(409, `Offer is already ${offer.status}`, 'OFFER_NOT_PENDING');
    }
    if (new Date(offer.expires_at) <= new Date()) {
      throw new AppError(409, 'Offer has expired', 'OFFER_EXPIRED');
    }

    const orderRes = await client.query(`SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [offer.order_id]);
    if (orderRes.rowCount === 0) throw new AppError(404, 'Order not found', 'ORDER_NOT_FOUND');
    const order = orderRes.rows[0];
    if (order.status !== 'READY' || order.rider_id !== null) {
      throw new AppError(409, 'Order is already assigned or no longer ready', 'ORDER_ALREADY_ASSIGNED');
    }

    const riderRes = await client.query(`SELECT * FROM riders WHERE id = $1 FOR UPDATE`, [riderId]);
    if (riderRes.rowCount === 0) throw new AppError(404, 'Rider not found', 'RIDER_NOT_FOUND');
    const rider = riderRes.rows[0];
    if (!rider.is_available || rider.active_orders_count >= rider.capacity) {
      throw new AppError(409, 'Rider capacity exceeded or unavailable', 'CAPACITY_EXCEEDED');
    }

    await client.query(
      `UPDATE dispatch_offers SET status = 'ACCEPTED', responded_at = NOW() WHERE id = $1`,
      [offerId]
    );
    await client.query(`UPDATE orders SET rider_id = $1 WHERE id = $2`, [riderId, order.id]);
    await client.query(`UPDATE riders SET active_orders_count = active_orders_count + 1 WHERE id = $1`, [riderId]);
    await client.query(
      `INSERT INTO order_events (order_id, event_type, actor_id, metadata)
       VALUES ($1, 'RIDER_ASSIGNED', $2, $3::jsonb)`,
      [order.id, riderId, JSON.stringify({ offer_id: offerId })]
    );

    // Batching: pair with the rider's other not-yet-picked-up order if both fit one route.
    const partners = await client.query(
      `SELECT * FROM orders
       WHERE rider_id = $1 AND status = 'READY' AND batch_id IS NULL AND id <> $2
       ORDER BY placed_at FOR UPDATE SKIP LOCKED`,
      [riderId, order.id]
    );
    const partner = partners.rows.find((p) => isBatchCompatible(order, p));
    if (partner) {
      const batch = await client.query(`INSERT INTO batches (rider_id) VALUES ($1) RETURNING id`, [riderId]);
      const route = planRoute(partner, order);
      for (let i = 0; i < route.length; i++) {
        await client.query(`UPDATE orders SET batch_id = $1, route_sequence = $2 WHERE id = $3`, [
          batch.rows[0].id,
          i + 1,
          route[i].id,
        ]);
        await client.query(
          `INSERT INTO order_events (order_id, event_type, actor_id, metadata)
           VALUES ($1, 'ORDER_BATCHED', $2, $3::jsonb)`,
          [route[i].id, riderId, JSON.stringify({ batch_id: batch.rows[0].id, stop: i + 1 })]
        );
      }
    }

    const updated = await client.query(`SELECT * FROM orders WHERE id = $1`, [order.id]);
    return { order: formatOrder(updated.rows[0]), partnerId: partner ? partner.id : null };
  });

  const { order, partnerId } = result;
  await syncOrderTracking(order.id);
  if (partnerId) await syncOrderTracking(partnerId);
  await redis.publish(
    `track:order:${order.id}`,
    JSON.stringify({
      type: 'assigned',
      order_id: order.id,
      rider_id: riderId,
      status: order.status,
      batch_id: order.batch_id,
      updated_at: order.updated_at,
    })
  );

  return { offer_id: offerId, order };
}

module.exports = {
  dispatchOrder,
  expireOffer,
  sweepDispatch,
  getPendingOffersForRider,
  acceptOffer,
};