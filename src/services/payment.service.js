const crypto = require('crypto');
const { withTransaction } = require('../config/db');
const { redis } = require('../config/redis');
const AppError = require('../utils/Apperror');

const REPLAY_WINDOW_SECONDS = 300; // 5 minutes

function verifyWebhookSignature(rawBodyBuffer, signatureHeader) {
  const secret = process.env.WEBHOOK_SECRET;
  if (!secret) {
    throw new Error('WEBHOOK_SECRET is not configured');
  }

  if (!signatureHeader || typeof signatureHeader !== 'string') {
    throw new AppError(401, 'Missing X-Signature header', 'INVALID_SIGNATURE');
  }

  const parts = {};
  for (const segment of signatureHeader.split(',')) {
    const [key, value] = segment.trim().split('=');
    if (key && value) {
      parts[key.trim()] = value.trim();
    }
  }

  const timestamp = Number(parts.t);
  const providedSig = parts.v1;

  if (!Number.isInteger(timestamp) || !providedSig) {
    throw new AppError(401, 'Malformed X-Signature header', 'INVALID_SIGNATURE');
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - timestamp) > REPLAY_WINDOW_SECONDS) {
    throw new AppError(401, 'Webhook timestamp outside replay window', 'STALE_WEBHOOK');
  }
  if (!Buffer.isBuffer(rawBodyBuffer)) {
    throw new AppError(
        400,
        'Raw JSON body is required (set Content-Type: application/json)',
        'INVALID_BODY'
    );
}

const rawBodyString = rawBodyBuffer.toString('utf8');
  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${rawBodyString}`)
    .digest('hex');

  const providedBuf = Buffer.from(providedSig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');

  if (
    providedBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(providedBuf, expectedBuf)
  ) {
    throw new AppError(401, 'Invalid webhook signature', 'INVALID_SIGNATURE');
  }

  return rawBodyString;
}

async function processPaymentWebhook(rawBodyBuffer, signatureHeader) {
  const rawBodyString = verifyWebhookSignature(rawBodyBuffer, signatureHeader);

  let event;
  try {
    event = JSON.parse(rawBodyString);
  } catch {
    throw new AppError(400, 'Invalid JSON payload', 'INVALID_JSON');
  }

  if (
    !event ||
    typeof event.id !== 'string' ||
    !event.id.trim() ||
    typeof event.type !== 'string' ||
    !event.data ||
    typeof event.data.order_id !== 'string' ||
    typeof event.data.amount !== 'number' ||
    event.data.amount < 0
  ) {
    throw new AppError(400, 'Invalid payment webhook body', 'VALIDATION_ERROR');
  }

  const { id: eventId, type: eventType, data } = event;
  const { order_id: orderId, amount } = data;

  const txResult = await withTransaction(async (client) => {
    const orderResult = await client.query(
      `SELECT * FROM orders WHERE id = $1 FOR UPDATE`,
      [orderId]
    );

    if (orderResult.rowCount === 0) {
      throw new AppError(404, 'Order not found', 'ORDER_NOT_FOUND');
    }

    const order = orderResult.rows[0];
    if (eventType === 'payment.succeeded' && Math.abs(amount - Number(order.total)) > 0.01) {
        throw new AppError(
            400,
            'Payment amount does not match order total',
            'AMOUNT_MISMATCH'
        );
    }

    // Idempotency check on event_id
    const eventInsert = await client.query(
      `
        INSERT INTO payment_events (event_id, order_id, event_type, amount, payload)
        VALUES ($1, $2, $3, $4, $5::jsonb)
        ON CONFLICT (event_id) DO NOTHING
        RETURNING event_id
      `,
      [eventId, orderId, eventType, amount, JSON.stringify(event)]
    );

    if (eventInsert.rowCount === 0) {
      return { received: true, duplicate: true, orderId, newStatus: null };
    }

    let newStatus = null;

    if (eventType === 'payment.succeeded') {
      if (order.status === 'PLACED') {
        const updated = await client.query(
          `
            UPDATE orders
            SET payment_status = 'PAID',
                status = 'ACCEPTED'
            WHERE id = $1
            RETURNING status, updated_at
          `,
          [orderId]
        );
        newStatus = updated.rows[0].status;

        await client.query(
          `
            INSERT INTO order_events (order_id, event_type, from_status, to_status, metadata)
            VALUES ($1, 'PAYMENT_SUCCEEDED', 'PLACED', 'ACCEPTED', $2::jsonb)
          `,
          [orderId, JSON.stringify({ event_id: eventId, amount })]
        );
      }
    } else if (eventType === 'payment.failed') {
      if (order.status === 'PLACED') {
        await client.query(
          `UPDATE orders SET payment_status = 'FAILED' WHERE id = $1`,
          [orderId]
        );
      }
    }

    await client.query(
      `UPDATE payment_events SET processed_at = NOW() WHERE event_id = $1`,
      [eventId]
    );

    return { received: true, duplicate: false, orderId, newStatus };
  });

  if (txResult.newStatus === 'ACCEPTED') {
    await redis.publish(
      `track:order:${txResult.orderId}`,
      JSON.stringify({
        type: 'status',
        order_id: txResult.orderId,
        status: 'ACCEPTED',
        updated_at: new Date().toISOString(),
      })
    );
  }

  return {
    received: txResult.received,
    duplicate: txResult.duplicate,
  };
}

module.exports = { processPaymentWebhook };