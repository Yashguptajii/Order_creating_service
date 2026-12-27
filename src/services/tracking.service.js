const { pool } = require('../config/db.js');
const { redis } = require('../config/redis.js');
const { riderOrdersKey, orderMetaKey, getRiderLocation } = require('./location.service.js');
const { estimateEtaSeconds } = require('../utils/geo.js');

const FINISHED = ['DELIVERED', 'CANCELLED'];

// In a batch, the second stop has to wait for the first drop-off.
async function getStopBefore(order) {
  if (!order.batch_id || Number(order.route_sequence) !== 2) return null;
  const { rows } = await pool.query(
    `SELECT dropoff_lat, dropoff_lng FROM orders
     WHERE batch_id = $1 AND route_sequence = 1 AND status NOT IN ('DELIVERED', 'CANCELLED')`,
    [order.batch_id]
  );
  return rows[0] ? { lat: rows[0].dropoff_lat, lng: rows[0].dropoff_lng } : null;
}

async function getLiveTracking(order) {
  if (!order.rider_id || FINISHED.includes(order.status)) return { location: null, etaSeconds: null };
  const location = await getRiderLocation(order.rider_id);
  if (!location) return { location: null, etaSeconds: null };

  const etaSeconds = estimateEtaSeconds({
    riderLat: location.lat,
    riderLng: location.lng,
    pickupLat: order.pickup_lat,
    pickupLng: order.pickup_lng,
    dropoffLat: order.dropoff_lat,
    dropoffLng: order.dropoff_lng,
    status: order.status,
    via: await getStopBefore(order),
  });
  return { location, etaSeconds };
}

// Mirrors an assigned order into Redis so location pings can publish an ETA without touching Postgres.
async function syncOrderTracking(orderId) {
  const { rows } = await pool.query(`SELECT * FROM orders WHERE id = $1`, [orderId]);
  const order = rows[0];
  if (!order || !order.rider_id) return;

  const pipe = redis.pipeline();
  if (FINISHED.includes(order.status)) {
    pipe.srem(riderOrdersKey(order.rider_id), order.id);
    pipe.del(orderMetaKey(order.id));
  } else {
    const via = await getStopBefore(order);
    pipe.sadd(riderOrdersKey(order.rider_id), order.id);
    pipe.del(orderMetaKey(order.id));
    pipe.hset(orderMetaKey(order.id), {
      pickup_lat: String(order.pickup_lat),
      pickup_lng: String(order.pickup_lng),
      dropoff_lat: String(order.dropoff_lat),
      dropoff_lng: String(order.dropoff_lng),
      status: order.status,
      ...(via ? { via_lat: String(via.lat), via_lng: String(via.lng) } : {}),
    });
    pipe.expire(orderMetaKey(order.id), 21600);
  }
  await pipe.exec();

  // The batch partner's route changes when this order moves on.
  if (order.batch_id && FINISHED.includes(order.status)) {
    const partners = await pool.query(
      `SELECT id FROM orders WHERE batch_id = $1 AND id <> $2 AND status NOT IN ('DELIVERED', 'CANCELLED')`,
      [order.batch_id, order.id]
    );
    for (const partner of partners.rows) await syncOrderTracking(partner.id);
  }
}

module.exports = { getLiveTracking, getStopBefore, syncOrderTracking };
