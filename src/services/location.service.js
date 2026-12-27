const { redis } = require('../config/redis.js');
const { estimateEtaSeconds } = require('../utils/geo.js');

const GEO_KEY = 'riders:geo';
const ONLINE_TTL_SECONDS = 60;

function riderLocKey(riderId) {
  return `rider:loc:${riderId}`;
}

function riderOnlineKey(riderId) {
  return `rider:online:${riderId}`;
}

function riderOrdersKey(riderId) {
  return `rider:orders:${riderId}`;
}

function orderMetaKey(orderId) {
  return `order:meta:${orderId}`;
}

// High-frequency 5-second ping: 100% Redis, zero PostgreSQL queries
async function recordRiderLocation(riderId, lat, lng) {
  const nowIso = new Date().toISOString();

  const pipeline = redis.pipeline();
  // Note: Redis GEOADD order is (longitude, latitude, member)
  pipeline.geoadd(GEO_KEY, lng, lat, riderId);
  pipeline.hset(riderLocKey(riderId), {
    lat: String(lat),
    lng: String(lng),
    updated_at: nowIso,
  });
  pipeline.set(riderOnlineKey(riderId), '1', 'EX', ONLINE_TTL_SECONDS);
  pipeline.smembers(riderOrdersKey(riderId));

  const results = await pipeline.exec();
  const activeOrderIds = results[3]?.[1] || [];

  // Fan out live coordinates + ETA to any customer tracking this rider's orders
  if (activeOrderIds.length > 0) {
    const metaPipeline = redis.pipeline();
    for (const orderId of activeOrderIds) {
      metaPipeline.hgetall(orderMetaKey(orderId));
    }
    const metaResults = await metaPipeline.exec();

    const pubPipeline = redis.pipeline();
    for (let i = 0; i < activeOrderIds.length; i++) {
      const orderId = activeOrderIds[i];
      const meta = metaResults[i]?.[1];

      let etaSeconds = null;
      if (meta && meta.dropoff_lat && meta.dropoff_lng) {
        etaSeconds = estimateEtaSeconds({
          riderLat: lat,
          riderLng: lng,
          pickupLat: Number(meta.pickup_lat),
          pickupLng: Number(meta.pickup_lng),
          dropoffLat: Number(meta.dropoff_lat),
          dropoffLng: Number(meta.dropoff_lng),
          status: meta.status || 'READY',
          via: meta.via_lat ? { lat: Number(meta.via_lat), lng: Number(meta.via_lng) } : null,
        });
      }

      pubPipeline.publish(
        `track:order:${orderId}`,
        JSON.stringify({
          type: 'location',
          order_id: orderId,
          rider_id: riderId,
          lat,
          lng,
          eta_seconds: etaSeconds,
          updated_at: nowIso,
        })
      );
    }
    await pubPipeline.exec();
  }

  return {
    rider_id: riderId,
    lat,
    lng,
    online: true,
    updated_at: nowIso,
  };
}

// Used by M4 dispatch worker: nearest online riders within radiusKm, lazily pruning silent riders
async function findNearestOnlineRiders(lat, lng, radiusKm = 5, limit = 30) {
  const raw = await redis.geosearch(
    GEO_KEY,
    'FROMLONLAT',
    lng,
    lat,
    'BYRADIUS',
    radiusKm,
    'km',
    'ASC',
    'WITHDIST',
    'COUNT',
    limit
  );

  if (!raw || raw.length === 0) {
    return [];
  }

  const onlinePipe = redis.pipeline();
  for (const [riderId] of raw) {
    onlinePipe.exists(riderOnlineKey(riderId));
  }
  const onlineChecks = await onlinePipe.exec();

  const onlineRiders = [];
  const staleRiderIds = [];

  for (let i = 0; i < raw.length; i++) {
    const [riderId, distStr] = raw[i];
    const isOnline = onlineChecks[i]?.[1] === 1;

    if (isOnline) {
      onlineRiders.push({ riderId, distanceKm: Number(distStr) });
    } else {
      staleRiderIds.push(riderId);
    }
  }

  // Lazy cleanup: remove riders who went silent for > 60s from the geo index
  if (staleRiderIds.length > 0) {
    await redis.zrem(GEO_KEY, ...staleRiderIds);
  }

  return onlineRiders;
}

async function getRiderLocation(riderId) {
  const pipe = redis.pipeline();
  pipe.hgetall(riderLocKey(riderId));
  pipe.exists(riderOnlineKey(riderId));
  const [[, loc], [, onlineFlag]] = await pipe.exec();

  if (!loc || !loc.lat || !loc.lng) {
    return null;
  }

  return {
    rider_id: riderId,
    lat: Number(loc.lat),
    lng: Number(loc.lng),
    online: onlineFlag === 1,
    updated_at: loc.updated_at,
  };
}

module.exports = {
  recordRiderLocation,
  findNearestOnlineRiders,
  getRiderLocation,
  riderOrdersKey,
  orderMetaKey,
};