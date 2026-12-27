const bcrypt = require('bcryptjs');

const { pool, withTransaction } = require('../config/db.js');
const AppError = require('../utils/Apperror.js');
const { ensureZone } = require('../utils/zone.js');
const { signToken } = require('../middleware/auth.validation.js');

async function registerUser(data) {
  const email = data.email.toLowerCase();

  const passwordHash = await bcrypt.hash(data.password, 12);

  let createdUser;

  try {
    createdUser = await withTransaction(async (client) => {
      const userResult = await client.query(
        `
          INSERT INTO users (email, password_hash, role)
          VALUES ($1, $2, $3)
          RETURNING id, email, role, created_at
        `,
        [email, passwordHash, data.role]
      );

      const user = userResult.rows[0];

      if (data.role === 'restaurant') {
        const zoneId = await ensureZone(
          client,
          data.lat,
          data.lng
        );

        await client.query(
          `
            INSERT INTO restaurants (
              id,
              name,
              lat,
              lng,
              zone_id
            )
            VALUES ($1, $2, $3, $4, $5)
          `,
          [
            user.id,
            data.name,
            data.lat,
            data.lng,
            zoneId,
          ]
        );
      }

      if (data.role === 'rider') {
        await client.query(
          `
            INSERT INTO riders (
              id,
              capacity,
              active_orders_count,
              is_available
            )
            VALUES ($1, $2, 0, TRUE)
          `,
          [user.id, data.capacity ?? 2]
        );
      }

      return user;
    });
  } catch (error) {
    // PostgreSQL unique_violation.
    if (error.code === '23505') {
      throw new AppError(409, 'An account with this email already exists', 'EMAIL_TAKEN');
    }

    throw error;
  }

  const token = signToken(createdUser);

  return {
    user: createdUser,
    token,
  };
}

async function loginUser(data) {
  const email = data.email.toLowerCase();

  const result = await pool.query(
    `
      SELECT id, email, password_hash, role, created_at
      FROM users
      WHERE LOWER(email) = $1
    `,
    [email]
  );

  if (result.rowCount === 0) {
    throw new AppError(401, 'Invalid email or password', 'INVALID_CREDENTIALS');
  }

  const user = result.rows[0];

  const passwordMatches = await bcrypt.compare(
    data.password,
    user.password_hash
  );

  if (!passwordMatches) {
    throw new AppError(401, 'Invalid email or password', 'INVALID_CREDENTIALS');
  }

  const safeUser = {
    id: user.id,
    email: user.email,
    role: user.role,
    created_at: user.created_at,
  };

  const token = signToken(safeUser);

  return {
    user: safeUser,
    token,
  };
}

async function getProfile(userId) {
  const userResult = await pool.query(
    `
      SELECT id, email, role, created_at
      FROM users
      WHERE id = $1
    `,
    [userId]
  );

  if (userResult.rowCount === 0) {
    throw new AppError(404, 'User not found', 'USER_NOT_FOUND');
  }

  const user = userResult.rows[0];

  let profile = {};

  if (user.role === 'rider') {
    const riderResult = await pool.query(
      `
        SELECT
          capacity,
          active_orders_count,
          is_available,
          updated_at
        FROM riders
        WHERE id = $1
      `,
      [user.id]
    );

    if (riderResult.rowCount === 0) {
      throw new AppError(500, 'Rider profile is missing');
    }

    profile = riderResult.rows[0];
  }

  if (user.role === 'restaurant') {
    const restaurantResult = await pool.query(
      `
        SELECT
          name,
          lat,
          lng,
          zone_id,
          created_at
        FROM restaurants
        WHERE id = $1
      `,
      [user.id]
    );

    if (restaurantResult.rowCount === 0) {
      throw new AppError(500, 'Restaurant profile is missing');
    }

    profile = restaurantResult.rows[0];
  }

  return {
    ...user,
    ...profile,
  };
}

module.exports = {
  registerUser,
  loginUser,
  getProfile,
};
