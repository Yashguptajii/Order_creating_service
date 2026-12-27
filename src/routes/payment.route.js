const express = require('express');
const { processPaymentWebhook } = require('../services/payment.service.js');
const {asyncHandler} = require('../utils/Asynchandler.js');

const router = express.Router();

// POST /api/payments/webhook (uses raw body for exact HMAC verification)
router.post(
  '/webhook',
  express.raw({ type: 'application/json', limit: '1mb' }),
  asyncHandler(async (req, res) => {
    const result = await processPaymentWebhook(req.body, req.headers['x-signature']);
    res.status(200).json(result);
  })
);

module.exports = router;