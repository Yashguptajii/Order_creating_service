const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { redis } = require('../config/redis');

function resolveActorKey(req) {
  if (req.user?.id) return `u:${req.user.id}`;

  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    try {
      const decoded = jwt.verify(authHeader.slice(7).trim(), process.env.JWT_SECRET, {
        issuer: 'food-delivery-api',
        audience: 'food-delivery-client',
      });
      if (decoded?.sub) return `u:${decoded.sub}`;
    } catch {
      // Invalid token falls back to IP bucket; authenticate middleware still returns 401
    }
  }

  return `ip:${req.ip || 'anonymous'}`;
}

function rateLimit({ keyPrefix, windowSeconds = 60, maxRequests = 120 }) {
  return async (req, res, next) => {
    try {
      const actor = resolveActorKey(req);
      const key = `ratelimit:${keyPrefix}:${actor}`;
      const now = Date.now();
      const windowStart = now - windowSeconds * 1000;
      const member = `${now}-${crypto.randomBytes(4).toString('hex')}`;

      const pipe = redis.pipeline();
      pipe.zremrangebyscore(key, 0, windowStart);
      pipe.zadd(key, now, member);
      pipe.zcard(key);
      pipe.expire(key, windowSeconds + 5);

      const results = await pipe.exec();
      const count = results[2]?.[1] || 0;

      res.setHeader('X-RateLimit-Limit', String(maxRequests));
      res.setHeader('X-RateLimit-Remaining', String(Math.max(0, maxRequests - count)));

      if (count > maxRequests) {
        return res.status(429).json({
          success: false,
          code: 'RATE_LIMITED',
          message: `Too many requests. Limit is ${maxRequests} per ${windowSeconds}s.`,
        });
      }

      next();
    } catch (err) {
      console.error('[RateLimit] error:', err.message);
      next();
    }
  };
}

module.exports = { rateLimit };