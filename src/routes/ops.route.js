const express = require('express');
const { authenticate, authorize } = require('../middleware/auth.validation.js');
const { asyncHandler } = require('../utils/Asynchandler.js');
const { listDelays } = require('../services/support.service.js');
const { getZoneSurge } = require('../services/surge.service.js');
const { pool } = require('../config/db.js');

const router = express.Router();
router.use(authenticate, authorize('admin'));

// GET /api/ops/delays - classified delay reason for every order in flight
router.get(
  '/delays',
  asyncHandler(async (req, res) => {
    res.status(200).json(await listDelays(req.user));
  })
);

// GET /api/ops/surge - live demand/supply for zones with orders in flight
router.get(
  '/surge',
  asyncHandler(async (req, res) => {
    const zones = await pool.query(
      `SELECT DISTINCT z.id, z.name FROM zones z JOIN orders o ON o.zone_id = z.id
       WHERE o.status NOT IN ('DELIVERED', 'CANCELLED') LIMIT 100`
    );
    const result = [];
    for (const zone of zones.rows) result.push({ zone: zone.name, ...(await getZoneSurge(zone.id)) });
    res.status(200).json({ zones: result });
  })
);

module.exports = router;
