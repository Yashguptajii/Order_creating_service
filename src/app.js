const express = require('express');
const cors = require('cors');
const swaggerUi = require('swagger-ui-express');
const openApiSpec = require('../openapi.json');
const { pool } = require('./config/db');
const { redis } = require('./config/redis');
const authRoutes = require('./routes/auth.route');
const evalRoutes = require('./routes/eval.route');
const orderRoutes = require('./routes/order.route');
const paymentRoutes = require('./routes/payment.route');
const riderRoutes = require('./routes/rider.route.js');
const supportRoutes = require('./routes/support.route.js');
const opsRoutes = require('./routes/ops.route.js');
const { rateLimit } = require('./middleware/rateLimit.js');

const app = express();

// Trust reverse proxy headers (Render / Railway / Nginx) for accurate req.ip
app.set('trust proxy', 1);

app.use(cors());

// Mount payment webhook BEFORE express.json() so it receives the raw Buffer
app.use('/api/payments', paymentRoutes);

app.use(express.json({ limit: '1mb' }));

// Root info route
app.get('/', (req, res) => {
  res.status(200).json({
    service: 'Tomato Live API',
    status: 'ok',
    docs: '/docs',
    health: '/health',
  });
});

// Health check
app.get('/health', async (req, res, next) => {
  try {
    await pool.query('SELECT 1');
    await redis.ping();
    res.status(200).json({ status: 'ok' });
  } catch (err) {
    next(err);
  }
});

// OpenAPI docs
app.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec));

// Core routes (rate limited per authenticated actor ID, falling back to IP)
app.use('/api/auth', rateLimit({ keyPrefix: 'auth', windowSeconds: 60, maxRequests: 120 }), authRoutes);
app.use('/api/orders', rateLimit({ keyPrefix: 'orders', windowSeconds: 60, maxRequests: 1200 }), orderRoutes);
app.use('/api/riders', rateLimit({ keyPrefix: 'riders', windowSeconds: 60, maxRequests: 600 }), riderRoutes);
app.use('/api/support', rateLimit({ keyPrefix: 'support', windowSeconds: 60, maxRequests: 60 }), supportRoutes);

app.use('/api/ops', rateLimit({ keyPrefix: 'ops', windowSeconds: 60, maxRequests: 60 }), opsRoutes);

// Env-flagged eval hook
if (process.env.ENABLE_EVAL_HOOKS === 'true') {
  app.use('/api/eval', evalRoutes);
}

// 404 handler
app.use((req, res) => {
  res.status(404).json({
    success: false,
    code: 'NOT_FOUND',
    message: 'Route not found',
  });
});

// Central error handler
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);

  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({ success: false, code: 'INVALID_JSON', message: 'Request body is not valid JSON' });
  }
  if (err.type === 'entity.too.large') {
    return res.status(413).json({ success: false, code: 'PAYLOAD_TOO_LARGE', message: 'Request body is too large' });
  }

  if (err.isOperational) {
    return res.status(err.statusCode).json({
      success: false,
      code: err.code || 'APP_ERROR',
      message: err.message,
      ...(err.errors ? { errors: err.errors } : {}),
    });
  }

  if (err.code === '23505') {
    return res.status(409).json({
      success: false,
      code: 'CONFLICT',
      message: 'Resource already exists or violates a uniqueness rule',
    });
  }

  if (err.code === '23503' || err.code === '22P02') {
    return res.status(400).json({
      success: false,
      code: 'BAD_REQUEST',
      message: 'Invalid ID format or referenced record does not exist',
    });
  }

  if (err.code === '23514' || err.code === 'P0001') {
    return res.status(409).json({
      success: false,
      code: 'INVALID_STATE',
      message: err.message,
    });
  }

  console.error(err);

  return res.status(500).json({
    success: false,
    code: 'INTERNAL_ERROR',
    message: 'Internal server error',
  });
});

module.exports = app;