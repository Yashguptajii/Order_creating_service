
const GRID_SIZE = 0.05;

async function ensureZone(client, lat, lng) {
  if (
    typeof lat !== 'number' ||
    typeof lng !== 'number' ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lng) ||
    lat < -90 ||
    lat > 90 ||
    lng < -180 ||
    lng > 180
  ) {
    throw new Error('Invalid coordinates supplied to ensureZone');
  }

  const latCell = Math.floor(lat / GRID_SIZE);
  const lngCell = Math.floor(lng / GRID_SIZE);

  const zoneName = `ZONE_${latCell}_${lngCell}`;

  const centerLat = (latCell + 0.5) * GRID_SIZE;
  const centerLng = (lngCell + 0.5) * GRID_SIZE;

  const result = await client.query(
    `
      INSERT INTO zones (name, center_lat, center_lng)
      VALUES ($1, $2, $3)
      ON CONFLICT (name)
      DO UPDATE SET name = EXCLUDED.name
      RETURNING id
    `,
    [zoneName, centerLat, centerLng]
  );

  return result.rows[0].id;
}

module.exports = {
  ensureZone,
};