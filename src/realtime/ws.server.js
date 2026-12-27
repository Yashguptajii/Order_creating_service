const { WebSocketServer } = require('ws');
const jwt = require('jsonwebtoken');
const { URL } = require('url');
const { subscribeToOrder, buildOrderSnapshot } = require('./tracking.hub');

function attachTrackingWebSocket(httpServer) {
  const wss = new WebSocketServer({ server: httpServer });

  wss.on('connection', async (ws, req) => {
    let unsubscribe = null;

    try {
      const parsedUrl = new URL(req.url, `http://${req.headers.host}`);
      const match = parsedUrl.pathname.match(/^\/ws\/orders\/([^/]+)\/track$/);

      if (!match) {
        ws.close(1008, 'Invalid tracking path. Use /ws/orders/:id/track');
        return;
      }

      const orderId = match[1];
      const authHeader = req.headers.authorization;
      const token =
        parsedUrl.searchParams.get('token') ||
        (authHeader && authHeader.startsWith('Bearer ')
          ? authHeader.slice(7).trim()
          : null);

      if (!token) {
        ws.close(1008, 'Missing authentication token');
        return;
      }

      const decoded = jwt.verify(token, process.env.JWT_SECRET, {
        issuer: 'food-delivery-api',
        audience: 'food-delivery-client',
      });
      const user = { id: decoded.sub, role: decoded.role };

      const snapshot = await buildOrderSnapshot(orderId, user);
      ws.send(JSON.stringify(snapshot));

      unsubscribe = await subscribeToOrder(orderId, (payload) => {
        if (ws.readyState === ws.OPEN) {
          ws.send(payload);
        }
      });

      ws.on('close', () => {
        if (unsubscribe) unsubscribe().catch(() => {});
      });
    } catch (err) {
      ws.close(1008, err.message || 'Unauthorized');
    }
  });

  console.log('WebSocket Tracking Gateway attached at /ws/orders/:id/track');
  return wss;
}

module.exports = { attachTrackingWebSocket };