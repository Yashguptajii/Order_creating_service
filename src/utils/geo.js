const EARTH_RADIUS_KM = 6371;
const ROAD_FACTOR = 1.3;          // City roads are ~1.3x straight-line distance
const AVG_SPEED_KMH = 25;         // Average city rider speed
const PICKUP_BUFFER_SECONDS = 120; // 2 min handoff buffer before PICKED_UP

function toRad(deg) {
  return (deg * Math.PI) / 180;
}

function haversineKm(lat1, lng1, lat2, lng2) {
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function estimateEtaSeconds({
  riderLat,
  riderLng,
  pickupLat,
  pickupLng,
  dropoffLat,
  dropoffLng,
  status,
  via = null, // drop-off served before this one in a batch
}) {
  let distanceKm = 0;
  let bufferSeconds = 0;

  const stops = [[riderLat, riderLng]];
  if (status !== 'PICKED_UP') {
    stops.push([pickupLat, pickupLng]);
    bufferSeconds = PICKUP_BUFFER_SECONDS;
  }
  if (via) stops.push([via.lat, via.lng]);
  stops.push([dropoffLat, dropoffLng]);
  for (let i = 1; i < stops.length; i++) {
    distanceKm += haversineKm(...stops[i - 1], ...stops[i]);
  }

  const travelSeconds = ((distanceKm * ROAD_FACTOR) / AVG_SPEED_KMH) * 3600;
  return Math.max(60, Math.round(travelSeconds + bufferSeconds));
}

module.exports = {
  haversineKm,
  estimateEtaSeconds,
};