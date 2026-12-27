const express = require('express');
const { authenticate, authorize } = require('../middleware/auth.validation.js');
const validate = require('../middleware/validate.js');
const { createOrderSchema, updateStatusSchema } = require('../middleware/order.validator.js');
const orderService = require('../services/order.service.js');
const { subscribeToOrder, buildOrderSnapshot } = require('../realtime/tracking.hub.js');
const { asyncHandler } = require('../utils/Asynchandler.js');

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

// GET /api/orders/:id/track (Server-Sent Events)
router.get(
  '/:id/track',
  authenticate,
  asyncHandler(async (req, res) => {
    const orderId = req.params.id;
    const snapshot = await buildOrderSnapshot(orderId, req.user);

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    res.write(`data: ${JSON.stringify(snapshot)}\n\n`);

    const unsubscribe = await subscribeToOrder(orderId, (payload) => {
      res.write(`data: ${payload}\n\n`);
    });

    const heartbeat = setInterval(() => {
      res.write(': heartbeat\n\n');
    }, 20000);

    req.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe().catch(() => {});
    });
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