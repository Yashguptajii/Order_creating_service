const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const WebSocket = require('ws');

const BASE_URL = process.env.API_URL || 'http://localhost:3000';
const WS_BASE_URL = BASE_URL.replace(/^http/, 'ws');
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test';

async function api(path, { method = 'GET', token, headers = {}, body } = {}) {
  const reqHeaders = { ...headers };
  if (token) reqHeaders.Authorization = `Bearer ${token}`;
  if (body !== undefined && !reqHeaders['Content-Type']) {
    reqHeaders['Content-Type'] = 'application/json';
  }

  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: reqHeaders,
    body: typeof body === 'string' ? body : body ? JSON.stringify(body) : undefined,
  });

  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, body: json };
}

function signWebhook(rawBody, timestamp = Math.floor(Date.now() / 1000), secret = WEBHOOK_SECRET) {
  const v1 = crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody}`)
    .digest('hex');
  return `t=${timestamp},v1=${v1}`;
}

async function waitForOffers(riderId, riderToken, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await api(`/api/riders/${riderId}/offers`, { token: riderToken });
    if (res.status === 200 && res.body.offers.length > 0) {
      return res.body.offers;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for offers for rider ${riderId}`);
}

// =========================================================================
// 1. Health & OpenAPI /docs
// =========================================================================
test('Check 4: /health and OpenAPI /docs respond cleanly', async () => {
  const health = await api('/health');
  assert.equal(health.status, 200);
  assert.equal(health.body.status, 'ok');

  const docs = await fetch(`${BASE_URL}/docs/`);
  assert.equal(docs.status, 200, 'Expected /docs/ to return 200');
  const html = await docs.text();
  assert.ok(html.toLowerCase().includes('swagger'), 'Expected Swagger UI HTML at /docs');
});

// =========================================================================
// 2. Negative M2 & M6 checks + M5 (SSE & WS) + M7 (AI Support)
// =========================================================================
test('Checks 1, 2, 3: M2/M6 negatives, M5 live WS+SSE tracking & ETA, and M7 AI support', async () => {
  const near = { lat: 22.57, lng: 88.36 }; // Kolkata (isolated coords)
  const actors = await api('/api/eval/actors', {
    method: 'POST',
    body: { riders: 1, restaurants: 1, customers: 1, near, rider_capacity: 2 },
  });
  assert.equal(actors.status, 201);

  const rider = actors.body.riders[0];
  const restaurant = actors.body.restaurants[0];
  const customer = actors.body.customers[0];

  // Put rider online near restaurant
  const ping1 = await api(`/api/riders/${rider.id}/location`, {
    method: 'POST',
    token: rider.token,
    body: { lat: near.lat, lng: near.lng },
  });
  assert.equal(ping1.status, 200);

  // --- M2: Idempotent creation & payload conflict ---
  const idemKey = `e2e-${crypto.randomUUID()}`;
  const orderBody = {
    restaurant_id: restaurant.id,
    items: [{ name: 'Masala Dosa', price: 180, quantity: 1 }],
    total: 180,
    dropoff_lat: near.lat + 0.02,
    dropoff_lng: near.lng + 0.02,
  };

  const firstCreate = await api('/api/orders', {
    method: 'POST',
    token: customer.token,
    headers: { 'Idempotency-Key': idemKey },
    body: orderBody,
  });
  assert.equal(firstCreate.status, 201);
  const orderId = firstCreate.body.id;
  assert.equal(firstCreate.body.status, 'PLACED');
  assert.equal(firstCreate.body.total, 180);

  const retryCreate = await api('/api/orders', {
    method: 'POST',
    token: customer.token,
    headers: { 'Idempotency-Key': idemKey },
    body: orderBody,
  });
  assert.equal(retryCreate.status, 200);
  assert.equal(retryCreate.body.id, orderId);

  const conflictCreate = await api('/api/orders', {
    method: 'POST',
    token: customer.token,
    headers: { 'Idempotency-Key': idemKey },
    body: { ...orderBody, total: 999 },
  });
  assert.equal(conflictCreate.status, 409, 'Reusing Idempotency-Key with different body must return 409');

  // --- M2: Illegal transitions rejected ---
  const unpaidAccept = await api(`/api/orders/${orderId}/status`, {
    method: 'POST',
    token: restaurant.token,
    body: { status: 'ACCEPTED' },
  });
  assert.equal(unpaidAccept.status, 409, 'Accepting before payment must return 409');

  const illegalSkip = await api(`/api/orders/${orderId}/status`, {
    method: 'POST',
    token: restaurant.token,
    body: { status: 'DELIVERED' },
  });
  assert.ok([403, 409].includes(illegalSkip.status), `Expected 403/409 on illegal skip, got ${illegalSkip.status}`);

  // --- M6: Forged, stale, valid, and replayed payment webhooks ---
  const eventId = `evt_e2e_${crypto.randomUUID()}`;
  const rawWebhook = JSON.stringify({
    id: eventId,
    type: 'payment.succeeded',
    data: { order_id: orderId, amount: 180 },
  });

  const forged = await api('/api/payments/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Signature': 't=1700000000,v1=deadbeef' },
    body: rawWebhook,
  });
  assert.equal(forged.status, 401, 'Forged webhook must return 401');

  const stale = await api('/api/payments/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Signature': signWebhook(rawWebhook, 1000000) },
    body: rawWebhook,
  });
  assert.equal(stale.status, 401, 'Stale timestamp webhook must return 401');

  const validSig = signWebhook(rawWebhook);
  const validPay = await api('/api/payments/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Signature': validSig },
    body: rawWebhook,
  });
  assert.equal(validPay.status, 200);
  assert.equal(validPay.body.duplicate, false);

  const replayPay = await api('/api/payments/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Signature': validSig },
    body: rawWebhook,
  });
  assert.equal(replayPay.status, 200);
  assert.equal(replayPay.body.duplicate, true, 'Replayed event_id must be marked duplicate: true');

  // --- M5: Open WebSocket + SSE and verify live snapshot & location+ETA events ---
  const wsEvents = [];
  const ws = new WebSocket(`${WS_BASE_URL}/ws/orders/${orderId}/track?token=${customer.token}`);
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  ws.on('message', (data) => {
    wsEvents.push(JSON.parse(data.toString('utf8')));
  });

  // Also test SSE snapshot on GET /api/orders/:id/track
  const sseAbort = new AbortController();
  const sseRes = await fetch(`${BASE_URL}/api/orders/${orderId}/track`, {
    headers: { Authorization: `Bearer ${customer.token}` },
    signal: sseAbort.signal,
  });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();
  const firstChunk = await reader.read();
  const sseText = new TextDecoder().decode(firstChunk.value);
  assert.ok(sseText.includes('"type":"snapshot"'), `Expected SSE snapshot, got: ${sseText}`);
  sseAbort.abort();

  // Move order to READY -> rider accepts -> rider moves & pings -> WS must receive live location + ETA
  const readyRes = await api(`/api/orders/${orderId}/status`, {
    method: 'POST',
    token: restaurant.token,
    body: { status: 'READY' },
  });
  assert.equal(readyRes.status, 200);

  const [offer] = await waitForOffers(rider.id, rider.token);
  const acceptRes = await api(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
    method: 'POST',
    token: rider.token,
  });
  assert.equal(acceptRes.status, 200);

  // Send a fresh rider location ping so tracking broadcasts updated coords + ETA
  await api(`/api/riders/${rider.id}/location`, {
    method: 'POST',
    token: rider.token,
    body: { lat: near.lat + 0.005, lng: near.lng + 0.005 },
  });

  // Wait briefly for Pub/Sub -> WS delivery
  await new Promise((r) => setTimeout(r, 800));
  ws.close();

  const snapshotEvt = wsEvents.find((e) => e.type === 'snapshot');
  const locationEvt = wsEvents.find((e) => e.type === 'location');
  assert.ok(snapshotEvt, `Expected WS snapshot event, got: ${JSON.stringify(wsEvents)}`);
  assert.ok(locationEvt, `Expected WS live location event, got: ${JSON.stringify(wsEvents)}`);
  assert.ok(
    typeof locationEvt.eta_seconds === 'number' && locationEvt.eta_seconds >= 60,
    `Expected sensible numeric eta_seconds >= 60, got: ${locationEvt.eta_seconds}`
  );
  console.log('[M5 Verified] Live WS location event:', locationEvt);

  // --- M7: Grounded AI Support ---
  const askWhere = await api('/api/support/ask', {
    method: 'POST',
    token: customer.token,
    body: { order_id: orderId, question: 'Where is my order?' },
  });
  assert.equal(askWhere.status, 200, `AI support failed: ${JSON.stringify(askWhere.body)}`);
  assert.equal(askWhere.body.status, 'READY');
  assert.ok(askWhere.body.answer && askWhere.body.answer.length > 5);
  assert.ok(typeof askWhere.body.delay_reason === 'string');
  console.log('[M7 Verified - Where]:', askWhere.body.answer, '| delay_reason:', askWhere.body.delay_reason);

  const askLate = await api('/api/support/ask', {
    method: 'POST',
    token: customer.token,
    body: { order_id: orderId, question: 'Why is my order late?' },
  });
  assert.equal(askLate.status, 200);
  assert.equal(askLate.body.status, 'READY');
  console.log('[M7 Verified - Late]:', askLate.body.answer, '| delay_reason:', askLate.body.delay_reason);

  const askOffTopic = await api('/api/support/ask', {
    method: 'POST',
    token: customer.token,
    body: { order_id: orderId, question: 'Write me a poem about Paris' },
  });
  assert.equal(askOffTopic.status, 200);
  console.log('[M7 Verified - Off-topic]:', askOffTopic.body.answer);
});