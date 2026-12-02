-- CreateEnum
CREATE TYPE "AutoQueueStatus" AS ENUM ('READY_DRAFT', 'FLAGGED', 'BLOCKED', 'APPROVED', 'REJECTED');

-- CreateTable
CREATE TABLE "auto_queue_configs" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "store_id" TEXT NOT NULL,
    "sheet_name" TEXT NOT NULL DEFAULT 'Tracking Listing Mẫu SPF',
    "sheet_url" TEXT,
    "lark_wiki_token" TEXT DEFAULT 'Hxh1wAq8wisr75k7WuSjaRSQpwg',
    "lark_table_id" TEXT,
    "publish_mode" TEXT NOT NULL DEFAULT 'draft_batch',
    "default_template_id" TEXT,
    "block_printify_mockups" BOOLEAN NOT NULL DEFAULT true,
    "auto_trim_whitespace" BOOLEAN NOT NULL DEFAULT true,
    "auto_generate_ai_content" BOOLEAN NOT NULL DEFAULT false,
    "min_dpi" INTEGER NOT NULL DEFAULT 200,
    "min_margin_usd" DECIMAL(10,2) NOT NULL DEFAULT 12.00,
    "trademark_blacklist" TEXT[] DEFAULT ARRAY['disney', 'nike', 'marvel', 'taylor swift', 'nfl', 'star wars', 'pokemon']::TEXT[],
    "last_synced_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "auto_queue_configs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "auto_queue_items" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "store_id" TEXT NOT NULL,
    "design_id" TEXT NOT NULL,
    "template_id" TEXT,
    "wizard_draft_id" TEXT,
    "published_listing_id" TEXT,
    "sheet_row_key" TEXT NOT NULL,
    "lark_record_id" TEXT,
    "trello_card_url" TEXT,
    "status" "AutoQueueStatus" NOT NULL DEFAULT 'READY_DRAFT',
    "title" TEXT NOT NULL,
    "description_html" TEXT NOT NULL DEFAULT '',
    "tags" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "collections" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "alt_text" TEXT NOT NULL DEFAULT '',
    "ai_generated" BOOLEAN NOT NULL DEFAULT false,
    "selected_colors" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "retail_price_usd" DOUBLE PRECISION NOT NULL DEFAULT 32.99,
    "cost_price_usd" DOUBLE PRECISION NOT NULL DEFAULT 9.04,
    "auto_trimmed" BOOLEAN NOT NULL DEFAULT true,
    "block_printify_mockups" BOOLEAN NOT NULL DEFAULT true,
    "flow_type" TEXT NOT NULL DEFAULT 'STANDARD',
    "sheet_note" TEXT,
    "scale_metadata" JSONB,
    "gates" JSONB NOT NULL,
    "issue_type" TEXT,
    "flagged_keyword" TEXT,
    "issue_message" TEXT,
    "created_by" TEXT NOT NULL,
    "approved_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "auto_queue_items_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "auto_queue_configs_tenant_id_store_id_key" ON "auto_queue_configs"("tenant_id", "store_id");
CREATE INDEX "auto_queue_configs_tenant_id_idx" ON "auto_queue_configs"("tenant_id");
CREATE UNIQUE INDEX "auto_queue_items_tenant_id_store_id_sheet_row_key_key" ON "auto_queue_items"("tenant_id", "store_id", "sheet_row_key");
CREATE INDEX "auto_queue_items_tenant_id_store_id_status_idx" ON "auto_queue_items"("tenant_id", "store_id", "status");
CREATE INDEX "auto_queue_items_design_id_idx" ON "auto_queue_items"("design_id");

-- AddForeignKey
ALTER TABLE "auto_queue_configs" ADD CONSTRAINT "auto_queue_configs_store_id_fkey" FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "auto_queue_items" ADD CONSTRAINT "auto_queue_items_store_id_fkey" FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "auto_queue_items" ADD CONSTRAINT "auto_queue_items_design_id_fkey" FOREIGN KEY ("design_id") REFERENCES "designs"("id") ON DELETE CASCADE ON UPDATE CASCADE;
