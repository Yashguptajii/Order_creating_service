// Usage: ADMIN_EMAIL=you@example.com ADMIN_PASSWORD='at-least-12-chars' npm run admin:create
require('dotenv').config();
const bcrypt = require('bcryptjs');
const { pool } = require('../config/db.js');

async function main() {
  const email = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD || '';
  if (!email || password.length < 12) {
    throw new Error('Set ADMIN_EMAIL and ADMIN_PASSWORD (12 characters or more)');
  }
  const hash = await bcrypt.hash(password, 12);
  await pool.query(`INSERT INTO users (email, password_hash, role) VALUES ($1, $2, 'admin')`, [email, hash]);
  console.log(`Admin created: ${email}`);
  await pool.end();
}

main().catch((err) => {
  console.error(err.code === '23505' ? 'That email already exists' : err.message);
  process.exit(1);
});
