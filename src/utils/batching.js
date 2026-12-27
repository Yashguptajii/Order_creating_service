const { haversineKm } = require('./geo.js');

// Two orders share a route when the pickups are next to each other and the drop-offs are close.
const PICKUP_RADIUS_KM = 0.5;
const DROPOFF_RADIUS_KM = 2;
const SURGE_DROPOFF_RADIUS_KM = 3; // accept a longer detour when riders are scarce
const SURGE_THRESHOLD = 1.25;

function isBatchCompatible(a, b) {
  const surging = Math.max(Number(a.surge_multiplier || 1), Number(b.surge_multiplier || 1)) >= SURGE_THRESHOLD;
  return (
    haversineKm(a.pickup_lat, a.pickup_lng, b.pickup_lat, b.pickup_lng) <= PICKUP_RADIUS_KM &&
    haversineKm(a.dropoff_lat, a.dropoff_lng, b.dropoff_lat, b.dropoff_lng) <=
      (surging ? SURGE_DROPOFF_RADIUS_KM : DROPOFF_RADIUS_KM)
  );
}

// Returns [first, second]: the drop-off nearest to the pickup is visited first.
function planRoute(a, b) {
  const distance = (o) => haversineKm(o.pickup_lat, o.pickup_lng, o.dropoff_lat, o.dropoff_lng);
  return distance(a) <= distance(b) ? [a, b] : [b, a];
}

module.exports = { isBatchCompatible, planRoute, PICKUP_RADIUS_KM };
