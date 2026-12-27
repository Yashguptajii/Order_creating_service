-- Upgrade for databases created from an older schema.sql. Safe to run repeatedly.
UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = NOW()
WHERE status = 'PENDING' AND expires_at < NOW();

CREATE UNIQUE INDEX IF NOT EXISTS uq_one_pending_offer_per_order
ON dispatch_offers(order_id)
WHERE status = 'PENDING';
