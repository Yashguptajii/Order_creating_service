const express = require('express');
const { authenticate } = require('../middleware/auth.validation.js');
const validate = require('../middleware/validate.js');
const { supportAskSchema } = require('../middleware/support.validator.js');
const { askSupport } = require('../services/support.service.js');
const { asyncHandler } = require('../utils/Asynchandler.js');

const router = express.Router();

// POST /api/support/ask
router.post(
  '/ask',
  authenticate,
  validate(supportAskSchema),
  asyncHandler(async (req, res) => {
    const result = await askSupport(req.body.order_id, req.body.question, req.user);
    res.status(200).json(result);
  })
);

module.exports = router;