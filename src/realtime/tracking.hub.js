const { redisSub } = require('../config/redis.js');
const { getOrderById } = require('../services/order.service.js');
const { getLiveTracking } = require('../services/tracking.service.js');

// Map<orderId, Set<(payloadString) => void>>
const listenersByOrder = new Map();

redisSub.on('message', (channel, message) => {
  if (!channel.startsWith('track:order:')) return;
  const orderId = channel.slice('track:order:'.length);
  const listeners = listenersByOrder.get(orderId);
  if (!listeners) return;

  for (const send of listeners) {
    try {
      send(message);
    } catch (err) {
      console.error('[TrackingHub] listener send error:', err.message);
    }
  }
});

async function subscribeToOrder(orderId, sendFn) {
  let set = listenersByOrder.get(orderId);
  if (!set) {
    set = new Set();
    listenersByOrder.set(orderId, set);
    await redisSub.subscribe(`track:order:${orderId}`);
  }
  set.add(sendFn);

  // Return cleanup function
  return async () => {
    const current = listenersByOrder.get(orderId);
    if (!current) return;
    current.delete(sendFn);
    if (current.size === 0) {
      listenersByOrder.delete(orderId);
      await redisSub.unsubscribe(`track:order:${orderId}`);
    }
  };
}

async function buildOrderSnapshot(orderId, user) {
  // Reuses existing order lookup + ownership check (404 / 403)
  const order = await getOrderById(orderId, user);

  const { location: riderLocation, etaSeconds } = await getLiveTracking(order);

  return {
    type: 'snapshot',
    order_id: order.id,
    status: order.status,
    rider_id: order.rider_id,
    lat: riderLocation ? riderLocation.lat : null,
    lng: riderLocation ? riderLocation.lng : null,
    eta_seconds: etaSeconds,
    updated_at: riderLocation ? riderLocation.updated_at : order.updated_at,
  };
}

module.exports = {
  subscribeToOrder,
  buildOrderSnapshot,
};