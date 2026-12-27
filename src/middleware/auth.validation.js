const jwt = require('jsonwebtoken');
const { pool } = require('../config/db');
const { redis } = require('../config/redis');

const AUTH_CACHE_TTL_SECONDS = 300; // 5 minutes

function authCacheKey(userId) {
  return `user:auth:${userId}`;
}

async function invalidateUserAuthCache(userId) {
  try {
    await redis.del(authCacheKey(userId));
  } catch (cacheError) {
    console.error('Auth cache delete failed:', cacheError.message);
  }
}

function signToken(user) {
  if (!process.env.JWT_SECRET) {
    throw new Error('JWT_SECRET is not configured');
  }

  return jwt.sign(
    {
      sub: user.id,
      role: user.role,
    },
    process.env.JWT_SECRET,
    {
      expiresIn: process.env.JWT_EXPIRES_IN || '1d',
      issuer: 'food-delivery-api',
      audience: 'food-delivery-client',
    }
  );
}

async function authenticate(req, res, next) {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({
        success: false,
        code: 'UNAUTHORIZED',
        message: 'Authentication token is required',
      });
    }

    const token = authHeader.slice(7).trim();

    if (!token) {
      return res.status(401).json({
        success: false,
        code: 'UNAUTHORIZED',
        message: 'Authentication token is required',
      });
    }

    const decoded = jwt.verify(token, process.env.JWT_SECRET, {
      issuer: 'food-delivery-api',
      audience: 'food-delivery-client',
    });

    // Fast path: check Redis cache (~0.2 ms, avoids Postgres on 5s rider pings)
    try {
      const cached = await redis.get(authCacheKey(decoded.sub));
      if (cached) {
        req.user = JSON.parse(cached);
        return next();
      }
    } catch (cacheError) {
      console.error('Auth cache read failed, falling back to PostgreSQL:', cacheError.message);
    }

    // Cache miss: verify user & current role in PostgreSQL once, then cache
    const result = await pool.query(
      `
        SELECT id, email, role
        FROM users
        WHERE id = $1
      `,
      [decoded.sub]
    );

    if (result.rowCount === 0) {
      return res.status(401).json({
        success: false,
        code: 'UNAUTHORIZED',
        message: 'User account no longer exists',
      });
    }

    const user = {
      id: result.rows[0].id,
      email: result.rows[0].email,
      role: result.rows[0].role,
    };

    try {
      await redis.set(
        authCacheKey(user.id),
        JSON.stringify(user),
        'EX',
        AUTH_CACHE_TTL_SECONDS
      );
    } catch (cacheError) {
      console.error('Auth cache write failed:', cacheError.message);
    }

    req.user = user;
    next();
  } catch (error) {
    if (
      error.name === 'JsonWebTokenError' ||
      error.name === 'TokenExpiredError' ||
      error.name === 'NotBeforeError'
    ) {
      return res.status(401).json({
        success: false,
        code: 'UNAUTHORIZED',
        message: 'Invalid or expired authentication token',
      });
    }

    next(error);
  }
}

function authorize(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({
        success: false,
        code: 'UNAUTHORIZED',
        message: 'Authentication required',
      });
    }

    if (!allowedRoles.includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        code: 'FORBIDDEN',
        message: 'You do not have permission to access this resource',
      });
    }

    next();
  };
}

module.exports = {
  signToken,
  authenticate,
  authorize,
  invalidateUserAuthCache,
};