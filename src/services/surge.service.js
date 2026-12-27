const { pool } = require('../config/db.js');
const { findNearestOnlineRiders } = require('./location.service.js');

const SUPPLY_RADIUS_KM = 5;
const MAX_MULTIPLIER = 2;

// 1.00 while free riders cover the waiting orders, then +0.25 per unit of demand/supply, capped at 2.00.
function computeMultiplier(demand, supply) {
  if (demand <= supply) return 1;
  const ratio = demand / Math.max(supply, 0.5);
  return Math.min(MAX_MULTIPLIER, Math.round((1 + 0.25 * (ratio - 1)) * 20) / 20);
}

async function getZoneSurge(zoneId, { record = false } = {}) {
  const zone = await pool.query(`SELECT center_lat, center_lng FROM zones WHERE id = $1`, [zoneId]);
  if (zone.rowCount === 0) return { zone_id: zoneId, demand: 0, supply: 0, multiplier: 1 };

  const demandRes = await pool.query(
    `SELECT COUNT(*)::int AS cnt FROM orders
     WHERE zone_id = $1 AND rider_id IS NULL AND status IN ('ACCEPTED', 'READY')`,
    [zoneId]
  );
  const demand = demandRes.rows[0].cnt;

  const { center_lat: lat, center_lng: lng } = zone.rows[0];
  const nearby = await findNearestOnlineRiders(lat, lng, SUPPLY_RADIUS_KM, 1000);
  let supply = 0;
  if (nearby.length > 0) {
    const free = await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM riders
       WHERE id = ANY($1::uuid[]) AND is_available = TRUE AND active_orders_count < capacity`,
      [nearby.map((r) => r.riderId)]
    );
    supply = free.rows[0].cnt;
  }

  const multiplier = computeMultiplier(demand, supply);
  if (record) {
    await pool.query(
      `INSERT INTO surge_events (zone_id, demand_count, supply_count, multiplier) VALUES ($1, $2, $3, $4)`,
      [zoneId, demand, supply, multiplier]
    );
  }
  return { zone_id: zoneId, demand, supply, multiplier };
}

// Surge is advisory: a failure here must never block ordering.
async function safeZoneSurge(zoneId, options) {
  try {
    return await getZoneSurge(zoneId, options);
  } catch (err) {
    console.error('[Surge] falling back to 1.0:', err.message);
    return { zone_id: zoneId, demand: 0, supply: 0, multiplier: 1 };
  }
}

module.exports = { computeMultiplier, getZoneSurge, safeZoneSurge };
