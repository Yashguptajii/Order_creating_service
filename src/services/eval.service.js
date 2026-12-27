const crypto = require('crypto');
const { withTransaction } = require('../config/db.js');
const { ensureZone } = require('../utils/zone.js');
const { signToken } = require('../middleware/auth.validation.js');

const EVAL_PASSWORD_HASH =
  '$2a$10$evaldummyhashplaceholder000000000000000000000000000000';

function jitter(value, maxDelta = 0.008) {
  return value + (Math.random() * 2 - 1) * maxDelta;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

async function createEvalActors({
  riders: riderCount,
  restaurants: restaurantCount,
  customers: customerCount,
  near,
  rider_capacity: riderCapacity,
}) {
  const runTag = crypto.randomBytes(4).toString('hex');

  return withTransaction(async (client) => {
    const riders = [];
    const restaurants = [];
    const customers = [];

    for (let i = 0; i < riderCount; i++) {
      const email = `rider_${runTag}_${i}@eval.tomato`;
      const { rows } = await client.query(
        `INSERT INTO users (email, password_hash, role) VALUES ($1, $2, 'rider') RETURNING id, role`,
        [email, EVAL_PASSWORD_HASH]
      );
      await client.query(
        `INSERT INTO riders (id, capacity, active_orders_count, is_available) VALUES ($1, $2, 0, TRUE)`,
        [rows[0].id, riderCapacity]
      );
      riders.push({
        id: rows[0].id,
        token: signToken(rows[0]),
        capacity: riderCapacity,
      });
    }

    for (let i = 0; i < restaurantCount; i++) {
      const email = `rest_${runTag}_${i}@eval.tomato`;
      const lat = clamp(jitter(near.lat), -90, 90);
      const lng = clamp(jitter(near.lng), -180, 180);
      const zoneId = await ensureZone(client, lat, lng);

      const { rows } = await client.query(
        `INSERT INTO users (email, password_hash, role) VALUES ($1, $2, 'restaurant') RETURNING id, role`,
        [email, EVAL_PASSWORD_HASH]
      );
      await client.query(
        `INSERT INTO restaurants (id, name, lat, lng, zone_id) VALUES ($1, $2, $3, $4, $5)`,
        [rows[0].id, `Eval Restaurant ${i + 1}`, lat, lng, zoneId]
      );
      restaurants.push({
        id: rows[0].id,
        token: signToken(rows[0]),
      });
    }

    for (let i = 0; i < customerCount; i++) {
      const email = `cust_${runTag}_${i}@eval.tomato`;
      const { rows } = await client.query(
        `INSERT INTO users (email, password_hash, role) VALUES ($1, $2, 'customer') RETURNING id, role`,
        [email, EVAL_PASSWORD_HASH]
      );
      customers.push({
        id: rows[0].id,
        token: signToken(rows[0]),
      });
    }

    return { riders, restaurants, customers };
  });
}

module.exports = { createEvalActors };