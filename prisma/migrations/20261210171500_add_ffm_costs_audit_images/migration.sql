-- Additive migration: Fulfillment Hub Costs, Shopify Thumbnails, Split Lineage & Missing-Item Audit

ALTER TYPE "FfmIssueTag" ADD VALUE IF NOT EXISTS 'MISSING_ITEM_SYNC';
ALTER TYPE "FfmIssueTag" ADD VALUE IF NOT EXISTS 'MISSING_COST';

ALTER TABLE "ffm_google_credentials"
  ADD COLUMN IF NOT EXISTS "merchize_api_token_enc" BYTEA,
  ADD COLUMN IF NOT EXISTS "merchize_api_url" TEXT;

ALTER TABLE "ffm_orders"
  ADD COLUMN IF NOT EXISTS "shopify_total_qty" INTEGER;

ALTER TABLE "ffm_order_items"
  ADD COLUMN IF NOT EXISTS "image_url" TEXT,
  ADD COLUMN IF NOT EXISTS "base_cost" DECIMAL(12, 2),
  ADD COLUMN IF NOT EXISTS "shipping_cost" DECIMAL(12, 2),
  ADD COLUMN IF NOT EXISTS "total_cost" DECIMAL(12, 2),
  ADD COLUMN IF NOT EXISTS "cost_source" TEXT,
  ADD COLUMN IF NOT EXISTS "cost_updated_at" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "split_from_item_id" TEXT;

CREATE INDEX IF NOT EXISTS "ffm_order_items_tenant_cost_idx"
  ON "ffm_order_items"("tenant_id", "status", "total_cost");
