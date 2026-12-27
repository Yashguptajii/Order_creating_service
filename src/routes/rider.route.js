const express = require('express');
const { authenticate, authorize } = require('../middleware/auth.validation.js');
const validate = require('../middleware/validate.js');
const { locationPingSchema } = require('../middleware/rider.validator.js');
const { recordRiderLocation } = require('../services/location.service.js');
const AppError = require('../utils/Apperror.js');
const {asyncHandler} = require('../utils/Asynchandler');
const { getPendingOffersForRider, acceptOffer } = require('../services/dispatch.service.js');

const router = express.Router();

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
router.param('id', (req, res, next, id) =>
  next(UUID.test(id) ? undefined : new AppError(400, 'Invalid rider id', 'BAD_REQUEST'))
);

// POST /api/riders/:id/location
router.post(
  '/:id/location',
  authenticate,
  authorize('rider', 'admin'),
  validate(locationPingSchema),
  asyncHandler(async (req, res) => {
    if (req.user.role === 'rider' && req.user.id !== req.params.id) {
      throw new AppError(403, 'Riders can only update their own location', 'FORBIDDEN');
    }

    const result = await recordRiderLocation(
      req.params.id,
      req.body.lat,
      req.body.lng
    );

    res.status(200).json(result);
  })
);
// GET /api/riders/:id/offers
router.get(
  '/:id/offers',
  authenticate,
  authorize('rider', 'admin'),
  asyncHandler(async (req, res) => {
    if (req.user.role === 'rider' && req.user.id !== req.params.id) {
      throw new AppError(403, 'Riders can only view their own offers', 'FORBIDDEN');
    }

    const result = await getPendingOffersForRider(req.params.id);
    res.status(200).json(result);
  })
);

// POST /api/riders/:id/offers/:offerId/accept
router.post(
  '/:id/offers/:offerId/accept',
  authenticate,
  authorize('rider', 'admin'),
  asyncHandler(async (req, res) => {
    if (req.user.role === 'rider' && req.user.id !== req.params.id) {
      throw new AppError(403, 'Riders can only accept their own offers', 'FORBIDDEN');
    }

    const result = await acceptOffer(req.params.id, req.params.offerId);
    res.status(200).json(result);
  })
);

module.exports = router;