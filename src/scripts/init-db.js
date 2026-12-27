// Creates the schema on an empty database and applies upgrades. Runs before the server starts.
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { pool } = require('../config/db.js');

const sqlFile = (name) => fs.readFileSync(path.join(__dirname, '../../sql', name), 'utf8');

async function connectWithRetry(attempts = 15) {
  for (let i = 1; ; i++) {
    try {
      return await pool.connect();
    } catch (err) {
      if (i >= attempts) throw err;
      console.log(`[init-db] database not ready (${err.message}), retrying`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

async function main() {
  const client = await connectWithRetry();
  try {
    await client.query('SELECT pg_advisory_lock(424242)'); // one instance at a time
    const { rows } = await client.query(`SELECT to_regclass('public.users') AS users_table`);
    if (!rows[0].users_table) {
      await client.query(sqlFile('schema.sql')); // multi-statement queries run as one transaction
      console.log('[init-db] schema created');
    }
    await client.query(sqlFile('002_dispatch_guards.sql'));
    await client.query('SELECT pg_advisory_unlock(424242)');
    console.log('[init-db] database ready');
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error('[init-db] failed:', err.message);
  process.exit(1);
});
