const crypto = require('crypto');

const BASE_URL = process.env.API_URL || 'http://localhost:3000';
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test';

const RIDER_COUNT = Number(process.env.RIDER_COUNT || 100);
const RESTAURANT_COUNT = Number(process.env.RESTAURANT_COUNT || 20);
const CUSTOMER_COUNT = Number(process.env.CUSTOMER_COUNT || 50);
const ORDER_COUNT = Number(process.env.ORDER_COUNT || 200);
const RIDER_CAPACITY = Number(process.env.RIDER_CAPACITY || 2);
const MAX_RUNTIME_MS = Number(process.env.MAX_RUNTIME_MS || 120000);

const CENTER = { lat: 26.45, lng: 80.33 };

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

async function runInBatches(items, batchSize, fn) {
  const results = [];
  for (let i = 0; i < items.length; i += batchSize) {
    const slice = items.slice(i, i + batchSize);
    const batchResults = await Promise.all(slice.map(fn));
    results.push(...batchResults);
  }
  return results;
}

async function sendSignedWebhook(orderId, amount) {
  const rawBody = JSON.stringify({
    id: `evt_sim_${crypto.randomUUID()}`,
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

async function main() {
  const startTime = Date.now();
  console.log(
    `Starting simulator: ${RIDER_COUNT} riders (cap=${RIDER_CAPACITY}), ${ORDER_COUNT} orders against ${BASE_URL}`
  );

  // 1. Seed actors via eval hook
  const actorsRes = await api('/api/eval/actors', {
    method: 'POST',
    body: {
      riders: RIDER_COUNT,
      restaurants: RESTAURANT_COUNT,
      customers: CUSTOMER_COUNT,
      near: CENTER,
      rider_capacity: RIDER_CAPACITY,
    },
  });

  if (actorsRes.status !== 201) {
    throw new Error(`Eval actors failed (${actorsRes.status}): ${JSON.stringify(actorsRes.body)}`);
  }

  const { riders, restaurants, customers } = actorsRes.body;

  // Give each rider an initial position near CENTER
  const riderState = riders.map((r) => ({
    ...r,
    lat: CENTER.lat + (Math.random() - 0.5) * 0.02,
    lng: CENTER.lng + (Math.random() - 0.5) * 0.02,
  }));

  const stats = {
    pingsSent: 0,
    ordersCreated: 0,
    ordersReady: 0,
    offersAccepted: 0,
    ordersDelivered: 0,
    doubleAssignments: 0,
    capacityViolations: 0,
    batchedAccepts: 0,
  };
  // Orders each rider holds, tracked on the client. (A database CHECK would hide a server-side miscount.)
  const load = new Map();

  // Track orderId -> riderId to detect any double assignment
  const assignedMap = new Map();
  const activeDeliveries = new Set();

  // 2. Ping all 100 riders' locations (initial + every 5 seconds)
  async function pingAllRiders() {
    await runInBatches(riderState, 25, async (rider) => {
      // Simulate movement (~100-200m per tick)
      rider.lat += (Math.random() - 0.5) * 0.002;
      rider.lng += (Math.random() - 0.5) * 0.002;
      const res = await api(`/api/riders/${rider.id}/location`, {
        method: 'POST',
        token: rider.token,
        body: { lat: rider.lat, lng: rider.lng },
      });
      if (res.status === 200) stats.pingsSent++;
    });
  }

  await pingAllRiders();
  console.log(`Initial ${stats.pingsSent} rider location pings sent.`);

  const pingInterval = setInterval(() => {
    pingAllRiders().catch((err) => console.error('[Ping Loop]', err.message));
  }, 5000);

  // 3. Poll offers, accept, pick up, and deliver in the background
  let polling = false;
  const pollInterval = setInterval(async () => {
    if (polling) return;
    polling = true;
    try {
      await runInBatches(riderState, 25, async (rider) => {
        const offersRes = await api(`/api/riders/${rider.id}/offers`, {
          token: rider.token,
        });
        if (offersRes.status !== 200 || !offersRes.body?.offers?.length) return;

        for (const offer of offersRes.body.offers) {
          const accRes = await api(
            `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`,
            { method: 'POST', token: rider.token }
          );

          if (accRes.status === 200) {
            stats.offersAccepted++;
            load.set(rider.id, (load.get(rider.id) || 0) + 1);
            if (load.get(rider.id) > rider.capacity) stats.capacityViolations++;
            if (accRes.body.order?.batch_id) stats.batchedAccepts++;
            const prevRider = assignedMap.get(offer.order_id);
            if (prevRider && prevRider !== rider.id) {
              stats.doubleAssignments++;
              console.error(
                `DOUBLE ASSIGNMENT DETECTED on order ${offer.order_id}: ${prevRider} vs ${rider.id}`
              );
            } else {
              assignedMap.set(offer.order_id, rider.id);
            }

            // Simulate pickup -> delivery after a brief trip so riders free capacity
            if (!activeDeliveries.has(offer.order_id)) {
              activeDeliveries.add(offer.order_id);
              setTimeout(async () => {
                await api(`/api/orders/${offer.order_id}/status`, {
                  method: 'POST',
                  token: rider.token,
                  body: { status: 'PICKED_UP' },
                });
                setTimeout(async () => {
                  load.set(rider.id, load.get(rider.id) - 1);
                  const del = await api(`/api/orders/${offer.order_id}/status`, {
                    method: 'POST',
                    token: rider.token,
                    body: { status: 'DELIVERED' },
                  });
                  if (del.status === 200) stats.ordersDelivered++;
                }, 1500);
              }, 1500);
            }
          }
        }
      });
    } finally {
      polling = false;
    }
  }, 1000);

  // 4. Create 200 orders -> pay via signed webhook -> mark READY in waves of 20
  const orderIndexes = Array.from({ length: ORDER_COUNT }, (_, i) => i);
  await runInBatches(orderIndexes, 20, async (i) => {
    const customer = customers[i % customers.length];
    const restaurant = restaurants[i % restaurants.length];
    const total = 150 + (i % 5) * 50;

    const orderRes = await api('/api/orders', {
      method: 'POST',
      token: customer.token,
      headers: { 'Idempotency-Key': `sim-${startTime}-${i}` },
      body: {
        restaurant_id: restaurant.id,
        items: [{ name: `Dish ${i + 1}`, price: total, quantity: 1 }],
        total,
        dropoff_lat: CENTER.lat + (Math.random() - 0.5) * 0.03,
        dropoff_lng: CENTER.lng + (Math.random() - 0.5) * 0.03,
      },
    });
    if (orderRes.status !== 201) return;
    stats.ordersCreated++;

    const orderId = orderRes.body.id;
    const paid = await sendSignedWebhook(orderId, total);
    if (paid.status !== 200) return;

    const ready = await api(`/api/orders/${orderId}/status`, {
      method: 'POST',
      token: restaurant.token,
      body: { status: 'READY' },
    });
    if (ready.status === 200) stats.ordersReady++;
  });

  console.log(`All ${stats.ordersReady}/${ORDER_COUNT} orders are READY. Waiting for deliveries...`);

  // 5. Wait until all orders are delivered or MAX_RUNTIME_MS elapses
  const deadline = startTime + MAX_RUNTIME_MS;
  while (stats.ordersDelivered < stats.ordersReady && Date.now() < deadline) {
    console.log(
      `Progress: assigned=${assignedMap.size}/${stats.ordersReady}, delivered=${stats.ordersDelivered}/${stats.ordersReady}, pings=${stats.pingsSent}`
    );
    await new Promise((r) => setTimeout(r, 3000));
  }

  clearInterval(pingInterval);
  clearInterval(pollInterval);

  const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(1);
  console.log('\n=== SIMULATION SUMMARY ===');
  console.log(`Elapsed time        : ${elapsedSec}s`);
  console.log(`Location pings sent : ${stats.pingsSent}`);
  console.log(`Orders created      : ${stats.ordersCreated}/${ORDER_COUNT}`);
  console.log(`Orders marked READY : ${stats.ordersReady}/${ORDER_COUNT}`);
  console.log(`Orders assigned     : ${assignedMap.size}/${stats.ordersReady}`);
  console.log(`Orders delivered    : ${stats.ordersDelivered}/${stats.ordersReady}`);
  console.log(`Double assignments  : ${stats.doubleAssignments}`);
  console.log(`Capacity violations : ${stats.capacityViolations}`);
  console.log(`Batched (2nd order)  : ${stats.batchedAccepts}`);

  if (stats.doubleAssignments > 0 || stats.capacityViolations > 0 || stats.ordersDelivered < ORDER_COUNT) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Simulator failed:', err);
  process.exit(1);
});