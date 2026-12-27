const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const BASE_URL = process.env.API_URL || 'http://localhost:3000';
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

async function sendSignedPaymentWebhook(orderId, amount = 250) {
  const rawBody = JSON.stringify({
    id: `evt_race_${crypto.randomUUID()}`,
    type: 'payment.succeeded',
    data: { order_id: orderId, amount },
  });
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto
    .createHmac('sha256', WEBHOOK_SECRET)
    .update(`${t}.${rawBody}`)
    .digest('hex');

  return api('/api/payments/webhook', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Signature': `t=${t},v1=${v1}`,
    },
    body: rawBody,
  });
}

async function createReadyOrder({ customerToken, restaurantId, restaurantToken, dropoff }) {
  const created = await api('/api/orders', {
    method: 'POST',
    token: customerToken,
    headers: { 'Idempotency-Key': `race-${crypto.randomUUID()}` },
    body: {
      restaurant_id: restaurantId,
      items: [{ name: 'Biryani', price: 250, quantity: 1 }],
      total: 250,
      dropoff_lat: dropoff.lat,
      dropoff_lng: dropoff.lng,
    },
  });
  assert.equal(created.status, 201, `Create order failed: ${JSON.stringify(created.body)}`);
  const orderId = created.body.id;

  const paid = await sendSignedPaymentWebhook(orderId, 250);
  assert.equal(paid.status, 200, `Payment webhook failed: ${JSON.stringify(paid.body)}`);

  const ready = await api(`/api/orders/${orderId}/status`, {
    method: 'POST',
    token: restaurantToken,
    body: { status: 'READY' },
  });
  assert.equal(ready.status, 200, `Mark READY failed: ${JSON.stringify(ready.body)}`);
  return orderId;
}

async function waitForOffers(riderId, riderToken, expectedCount = 1, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await api(`/api/riders/${riderId}/offers`, { token: riderToken });
    if (res.status === 200 && res.body.offers.length >= expectedCount) {
      return res.body.offers;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${expectedCount} offer(s) for rider ${riderId}`);
}

// =========================================================================
// TEST 1: 20 parallel accepts on the same offer -> exactly 1 wins, 19 fail
// =========================================================================
test('Race 1: 20 concurrent accepts on one offer never double-assign or double-count', async () => {
  const near = { lat: 28.61, lng: 77.21 }; // Delhi (isolated coords)
  const actors = await api('/api/eval/actors', {
    method: 'POST',
    body: { riders: 1, restaurants: 1, customers: 1, near, rider_capacity: 2 },
  });
  assert.equal(actors.status, 201);

  const rider = actors.body.riders[0];
  const restaurant = actors.body.restaurants[0];
  const customer = actors.body.customers[0];

  const ping = await api(`/api/riders/${rider.id}/location`, {
    method: 'POST',
    token: rider.token,
    body: near,
  });
  assert.equal(ping.status, 200);

  const orderId = await createReadyOrder({
    customerToken: customer.token,
    restaurantId: restaurant.id,
    restaurantToken: restaurant.token,
    dropoff: { lat: near.lat + 0.01, lng: near.lng + 0.01 },
  });

  const [offer] = await waitForOffers(rider.id, rider.token, 1);
  assert.equal(offer.order_id, orderId);

  // Fire 20 simultaneous accept requests for the same offer
  const results = await Promise.all(
    Array.from({ length: 20 }, () =>
      api(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
        method: 'POST',
        token: rider.token,
      })
    )
  );

  const wins = results.filter((r) => r.status === 200);
  const conflicts = results.filter((r) => r.status === 409);

  assert.equal(wins.length, 1, `Expected 1 win, got ${wins.length}`);
  assert.equal(conflicts.length, 19, `Expected 19 conflicts, got ${conflicts.length}`);

  const profile = await api('/api/auth/me', { token: rider.token });
  assert.equal(profile.body.data.active_orders_count, 1);
});

// =========================================================================
// TEST 2: Capacity=1 rider and 2 ready orders -> one offer, the next only after delivery
// =========================================================================
test('Race 2: Rider with capacity 1 is offered one order at a time and never exceeds capacity', async () => {
  const near = { lat: 12.97, lng: 77.59 }; // Bengaluru (isolated coords)
  const actors = await api('/api/eval/actors', {
    method: 'POST',
    body: { riders: 1, restaurants: 1, customers: 2, near, rider_capacity: 1 },
  });
  assert.equal(actors.status, 201);

  const rider = actors.body.riders[0];
  const restaurant = actors.body.restaurants[0];
  const [cust1, cust2] = actors.body.customers;

  await api(`/api/riders/${rider.id}/location`, {
    method: 'POST',
    token: rider.token,
    body: near,
  });

  await Promise.all([
    createReadyOrder({
      customerToken: cust1.token,
      restaurantId: restaurant.id,
      restaurantToken: restaurant.token,
      dropoff: { lat: near.lat + 0.01, lng: near.lng + 0.01 },
    }),
    createReadyOrder({
      customerToken: cust2.token,
      restaurantId: restaurant.id,
      restaurantToken: restaurant.token,
      dropoff: { lat: near.lat - 0.01, lng: near.lng - 0.01 },
    }),
  ]);

  const [first] = await waitForOffers(rider.id, rider.token, 1);
  await new Promise((r) => setTimeout(r, 4000)); // give the sweeper a chance to (wrongly) offer the second
  const pending = await api(`/api/riders/${rider.id}/offers`, { token: rider.token });
  assert.equal(pending.body.offers.length, 1, 'A full rider must not get a second offer');

  const accept = (offer) =>
    api(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, { method: 'POST', token: rider.token });
  assert.equal((await accept(first)).status, 200);

  const profile = await api('/api/auth/me', { token: rider.token });
  assert.equal(profile.body.data.active_orders_count, 1);
  assert.equal(profile.body.data.capacity, 1);

  for (const status of ['PICKED_UP', 'DELIVERED']) {
    const res = await api(`/api/orders/${first.order_id}/status`, {
      method: 'POST',
      token: rider.token,
      body: { status },
    });
    assert.equal(res.status, 200);
  }

  const [second] = await waitForOffers(rider.id, rider.token, 1);
  assert.notEqual(second.order_id, first.order_id);
  assert.equal((await accept(second)).status, 200);
});

// =========================================================================
// TEST 3: Late accept after 30s timeout fails with 409 & re-dispatches
// =========================================================================
test('Race 3: Expired offer rejects late accept (409) and moves to next nearest rider', async () => {
  const near = { lat: 19.07, lng: 72.87 }; // Mumbai (isolated coords)
  const actors = await api('/api/eval/actors', {
    method: 'POST',
    body: { riders: 2, restaurants: 1, customers: 1, near, rider_capacity: 2 },
  });
  assert.equal(actors.status, 201);

  const [riderA, riderB] = actors.body.riders;
  const restaurant = actors.body.restaurants[0];
  const customer = actors.body.customers[0];

  // Put both riders online (one will be closer to the jittered restaurant)
  await api(`/api/riders/${riderA.id}/location`, {
    method: 'POST',
    token: riderA.token,
    body: { lat: near.lat, lng: near.lng },
  });
  await api(`/api/riders/${riderB.id}/location`, {
    method: 'POST',
    token: riderB.token,
    body: { lat: near.lat + 0.02, lng: near.lng + 0.02 },
  });

  const orderId = await createReadyOrder({
    customerToken: customer.token,
    restaurantId: restaurant.id,
    restaurantToken: restaurant.token,
    dropoff: { lat: near.lat + 0.01, lng: near.lng + 0.01 },
  });

  // Find whichever rider got the first offer
  let firstRider = riderA;
  let secondRider = riderB;
  let firstOffer;
  try {
    [firstOffer] = await waitForOffers(riderA.id, riderA.token, 1, 4000);
  } catch {
    firstRider = riderB;
    secondRider = riderA;
    [firstOffer] = await waitForOffers(riderB.id, riderB.token, 1, 6000);
  }

  // Wait 32 seconds so the 30s offer expires and BullMQ re-dispatches
  await new Promise((r) => setTimeout(r, 32000));

  // Late accept by first rider MUST fail with 409
  const lateAccept = await api(
    `/api/riders/${firstRider.id}/offers/${firstOffer.offer_id}/accept`,
    { method: 'POST', token: firstRider.token }
  );
  assert.equal(lateAccept.status, 409, `Expected 409 on late accept, got ${lateAccept.status}`);

  // Second rider should now hold the fresh offer and accept cleanly
  const [secondOffer] = await waitForOffers(secondRider.id, secondRider.token, 1, 8000);
  assert.equal(secondOffer.order_id, orderId);

  const accepted = await api(
    `/api/riders/${secondRider.id}/offers/${secondOffer.offer_id}/accept`,
    { method: 'POST', token: secondRider.token }
  );
  assert.equal(accepted.status, 200);
});