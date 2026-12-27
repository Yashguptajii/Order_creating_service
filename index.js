require('dotenv').config();

const http = require('http');
const app = require('./src/app');
const { pool } = require('./src/config/db');
const { redis, redisSub, bullConnection } = require('./src/config/redis');
// Update this path if your folder is ./src/workers/dispatch.worker.js
const { startDispatchWorker } = require('./src/worker/dispatch.worker.js');
const { attachTrackingWebSocket } = require('./src/realtime/ws.server.js');

const PORT = Number(process.env.PORT || 3000);
const server = http.createServer(app);
attachTrackingWebSocket(server);
let worker = null;
if (process.env.START_WORKER !== 'false') {
  worker = startDispatchWorker();
}

server.listen(PORT, () => {
  console.log(`Tomato API running on http://localhost:${PORT}`);
});

let isShuttingDown = false;

async function shutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;

  console.log(`${signal} received, shutting down gracefully...`);
  // Open SSE/WebSocket streams would otherwise keep server.close() waiting forever.
  setTimeout(() => process.exit(0), 10000).unref();
  server.close(async () => {
    try {
      if (worker) {
        await worker.close();
      }
      await Promise.all([
        pool.end(),
        redis.quit(),
        redisSub.quit(),
        bullConnection.quit(),
      ]);
      process.exit(0);
    } catch (err) {
      console.error('Error during shutdown:', err);
      process.exit(1);
    }
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));