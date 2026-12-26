const express = require('express');
const { authenticate, authorize } = require('../middleware/auth');
const validate = require('../middleware/validate');
const { createOrderSchema, updateStatusSchema } = require('../middleware/order.validator');
const orderService = require('../services/order.service');
const asyncHandler = require('../utils/asyncHandler');

const router = express.Router();

// POST /api/orders
router.post(
  '/',
  authenticate,
  authorize('customer'),
  validate(createOrderSchema),
  asyncHandler(async (req, res) => {
    const idempotencyKey = req.headers['idempotency-key'];
    const { order, created } = await orderService.createOrder(
      req.user.id,
      idempotencyKey,
      req.body
    );

    res.status(created ? 201 : 200).json(order);
  })
);

// GET /api/orders/:id
router.get(
  '/:id',
  authenticate,
  asyncHandler(async (req, res) => {
    const order = await orderService.getOrderById(req.params.id, req.user);
    res.status(200).json(order);
  })
);

// POST /api/orders/:id/status
router.post(
  '/:id/status',
  authenticate,
  validate(updateStatusSchema),
  asyncHandler(async (req, res) => {
    const order = await orderService.updateOrderStatus(
      req.params.id,
      req.body.status,
      req.body.cancel_reason,
      req.user
    );
    res.status(200).json(order);
  })
);

module.exports = router;