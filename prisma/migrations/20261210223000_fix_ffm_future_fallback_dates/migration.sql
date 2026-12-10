-- Clamp legacy Sheet-imported orders that received a mid-month fallback date in the future
-- (e.g. 2026-12-15 when imported earlier in December) back to the 1st of their order_month
-- so they never sort above newer real Shopify orders or block incremental Shopify sync.
UPDATE "ffm_orders"
SET "order_date" = make_timestamptz(
  CAST(split_part("order_month", '-', 1) AS INT),
  CAST(split_part("order_month", '-', 2) AS INT),
  1,
  0,
  0,
  0,
  'UTC'
)
WHERE "shopify_order_id" IS NULL
  AND "order_date" > NOW()
  AND "order_month" ~ '^\d{4}-\d{2}$';
