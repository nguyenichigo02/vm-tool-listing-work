-- Fulfillment Hub additive-only migration (zero modifications to existing tables)

CREATE TYPE "FfmOrderKind" AS ENUM ('NORMAL', 'RESHIP', 'MANUAL', 'SAMPLE');
CREATE TYPE "FfmItemStatus" AS ENUM ('NEW', 'ROUTED', 'PENDING', 'FF_DONE', 'TRACKING_UPDATED', 'HAS_ISSUE', 'CANCELLED');
CREATE TYPE "FfmIssueTag" AS ENUM ('OUT_OF_STOCK', 'MISSING_DESIGN', 'WRONG_ADDRESS', 'UNMATCHED_SKU', 'CUSTOMER_HOLD', 'RESHIP_CONFIRM', 'OTHER');
CREATE TYPE "FfmBatchType" AS ENUM ('FFM_SYNC', 'CKF_PUSH', 'CUSTOM_PUSH', 'MERCHIZE_PUSH', 'INKHUB_SYNC', 'TRACKING_PUSH');
CREATE TYPE "FfmBatchStatus" AS ENUM ('PREVIEW', 'RUNNING', 'COMMITTED', 'FAILED', 'EXPIRED');
CREATE TYPE "FfmTrackingState" AS ENUM ('WAITING', 'READY', 'REVIEW', 'DONE', 'SKIPPED');

CREATE TABLE "ffm_factories" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "sheet_label" TEXT NOT NULL,
    "aliases" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "color_hex" TEXT NOT NULL DEFAULT '#6366f1',
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ffm_factories_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ffm_store_configs" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "store_id" TEXT,
    "shopify_domain" TEXT,
    "shopify_client_id" TEXT,
    "shopify_client_secret_enc" BYTEA,
    "shopify_static_token_enc" BYTEA,
    "encryption_key_id" TEXT,
    "ffm_tab_prefix" TEXT NOT NULL,
    "ckf_tab_name" TEXT,
    "custom_tab_name" TEXT,
    "merchize_batch_tab" TEXT,
    "merchize_whole_tab" TEXT,
    "order_hash" BOOLEAN NOT NULL DEFAULT false,
    "one_size_config_json" JSONB,
    "tracking_start_date" TEXT,
    "tracking_start_after_order" TEXT,
    "inkhub_aliases" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ffm_store_configs_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ffm_google_credentials" (
    "tenant_id" TEXT NOT NULL,
    "service_account_email" TEXT,
    "service_account_json_enc" BYTEA,
    "t17_api_key_enc" BYTEA,
    "encryption_key_id" TEXT,
    "ckf_sheet_id" TEXT NOT NULL DEFAULT '1CgAnBklxtmv8hjnvNOOabnsesl0RYabImTIRMBlsnpk',
    "custom_sheet_id" TEXT NOT NULL DEFAULT '16SHSFu7XJHtT2L01h_TWFIjwhbhq5QyTEUTlOgyhiP0',
    "merchize_sheet_id" TEXT NOT NULL DEFAULT '13_mLWtiaUOvIXM30vx7qeUAjv226qzYKrvHf-mh1NMk',
    "legacy_ffm_sheet_id" TEXT NOT NULL DEFAULT '1gT-ANPNZvNiFMWTAUHwfj8vVjS93VPt0Yxzo4K6NxXc',
    "lookup_mode" TEXT NOT NULL DEFAULT 'PASTE',
    "notify_customer" BOOLEAN NOT NULL DEFAULT true,
    "notify_if_delivered" BOOLEAN NOT NULL DEFAULT false,
    "stuck_days" INTEGER NOT NULL DEFAULT 14,
    "updated_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ffm_google_credentials_pkey" PRIMARY KEY ("tenant_id")
);

CREATE TABLE "ffm_orders" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "store_config_id" TEXT NOT NULL,
    "store_code" TEXT NOT NULL,
    "order_code" TEXT NOT NULL,
    "order_code_norm" TEXT NOT NULL,
    "order_number_int" INTEGER NOT NULL DEFAULT 0,
    "manual_order_code" TEXT,
    "original_order_code" TEXT,
    "order_kind" "FfmOrderKind" NOT NULL DEFAULT 'NORMAL',
    "shopify_order_id" TEXT,
    "order_month" TEXT NOT NULL,
    "order_date" TIMESTAMP(3) NOT NULL,
    "customer_name" TEXT NOT NULL,
    "customer_email" TEXT,
    "phone" TEXT,
    "country_code" TEXT NOT NULL DEFAULT 'US',
    "state_code" TEXT,
    "address1" TEXT NOT NULL DEFAULT '',
    "address2" TEXT,
    "city" TEXT NOT NULL DEFAULT '',
    "zip" TEXT NOT NULL DEFAULT '',
    "cs_note" TEXT,
    "created_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ffm_orders_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ffm_order_items" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "order_id" TEXT NOT NULL,
    "line_index" INTEGER NOT NULL DEFAULT 0,
    "shopify_line_item_id" TEXT,
    "factory_id" TEXT,
    "factory_code" TEXT,
    "status" "FfmItemStatus" NOT NULL DEFAULT 'NEW',
    "issue_tag" "FfmIssueTag",
    "item_title" TEXT NOT NULL,
    "parsed_title" TEXT NOT NULL,
    "color" TEXT,
    "size" TEXT,
    "sku" TEXT,
    "quantity" INTEGER NOT NULL DEFAULT 1,
    "personalize_text" TEXT,
    "product_type" TEXT,
    "front_design_url" TEXT,
    "back_design_url" TEXT,
    "mockup_front_url" TEXT,
    "mockup_back_url" TEXT,
    "factory_note" TEXT,
    "tracking_number" TEXT,
    "pushed_factory_at" TIMESTAMP(3),
    "pushed_by" TEXT,
    "version" INTEGER NOT NULL DEFAULT 1,
    "updated_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ffm_order_items_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ffm_preview_batches" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "type" "FfmBatchType" NOT NULL,
    "store_code" TEXT,
    "status" "FfmBatchStatus" NOT NULL DEFAULT 'PREVIEW',
    "summary_json" JSONB NOT NULL,
    "rows_json" JSONB NOT NULL,
    "error_message" TEXT,
    "committed_at" TIMESTAMP(3),
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ffm_preview_batches_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ffm_tracking_queue" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "store_code" TEXT NOT NULL,
    "order_code" TEXT NOT NULL,
    "order_number_int" INTEGER NOT NULL DEFAULT 0,
    "processing_date" TIMESTAMP(3),
    "yanwen_no" TEXT NOT NULL,
    "items_summary" TEXT NOT NULL DEFAULT '',
    "tracking_status" TEXT,
    "last_mile_carrier" TEXT,
    "last_mile_no" TEXT,
    "tracking_url" TEXT,
    "state" "FfmTrackingState" NOT NULL DEFAULT 'WAITING',
    "note" TEXT,
    "approved" BOOLEAN NOT NULL DEFAULT false,
    "approved_by_id" TEXT,
    "approved_at" TIMESTAMP(3),
    "pushed_at" TIMESTAMP(3),
    "pushed_by_id" TEXT,
    "last_check_at" TIMESTAMP(3),
    "registered_17t" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ffm_tracking_queue_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ffm_merchize_sku_rules" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "store_code" TEXT NOT NULL,
    "product_kind" TEXT NOT NULL,
    "personalized_mode" TEXT NOT NULL,
    "size_key" TEXT NOT NULL,
    "merchize_sku" TEXT NOT NULL,
    "merchize_type" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ffm_merchize_sku_rules_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ffm_sync_logs" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "batch_id" TEXT,
    "user_id" TEXT,
    "module" TEXT NOT NULL,
    "store_code" TEXT,
    "level" TEXT NOT NULL DEFAULT 'INFO',
    "order_code" TEXT,
    "result_code" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "meta_json" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ffm_sync_logs_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ffm_factories_tenant_id_code_key" ON "ffm_factories"("tenant_id", "code");
CREATE INDEX "ffm_factories_tenant_id_is_active_sort_order_idx" ON "ffm_factories"("tenant_id", "is_active", "sort_order");

CREATE UNIQUE INDEX "ffm_store_configs_tenant_id_code_key" ON "ffm_store_configs"("tenant_id", "code");
CREATE INDEX "ffm_store_configs_tenant_id_is_active_idx" ON "ffm_store_configs"("tenant_id", "is_active");
CREATE INDEX "ffm_store_configs_store_id_idx" ON "ffm_store_configs"("store_id");

CREATE UNIQUE INDEX "ffm_orders_tenant_id_store_code_order_code_norm_order_kind_key" ON "ffm_orders"("tenant_id", "store_code", "order_code_norm", "order_kind");
CREATE INDEX "ffm_orders_tenant_id_store_code_order_month_idx" ON "ffm_orders"("tenant_id", "store_code", "order_month");
CREATE INDEX "ffm_orders_tenant_id_order_date_idx" ON "ffm_orders"("tenant_id", "order_date");
CREATE INDEX "ffm_orders_tenant_id_order_number_int_idx" ON "ffm_orders"("tenant_id", "order_number_int");
CREATE INDEX "ffm_orders_tenant_id_manual_order_code_idx" ON "ffm_orders"("tenant_id", "manual_order_code");

CREATE INDEX "ffm_order_items_tenant_id_status_idx" ON "ffm_order_items"("tenant_id", "status");
CREATE INDEX "ffm_order_items_tenant_id_factory_code_status_idx" ON "ffm_order_items"("tenant_id", "factory_code", "status");
CREATE INDEX "ffm_order_items_order_id_line_index_idx" ON "ffm_order_items"("order_id", "line_index");

CREATE INDEX "ffm_preview_batches_tenant_id_user_id_type_created_at_idx" ON "ffm_preview_batches"("tenant_id", "user_id", "type", "created_at");
CREATE INDEX "ffm_preview_batches_tenant_id_status_expires_at_idx" ON "ffm_preview_batches"("tenant_id", "status", "expires_at");

CREATE UNIQUE INDEX "ffm_tracking_queue_tenant_id_key_key" ON "ffm_tracking_queue"("tenant_id", "key");
CREATE INDEX "ffm_tracking_queue_tenant_id_store_code_state_idx" ON "ffm_tracking_queue"("tenant_id", "store_code", "state");
CREATE INDEX "ffm_tracking_queue_tenant_id_state_approved_idx" ON "ffm_tracking_queue"("tenant_id", "state", "approved");
CREATE INDEX "ffm_tracking_queue_tenant_id_yanwen_no_idx" ON "ffm_tracking_queue"("tenant_id", "yanwen_no");

CREATE UNIQUE INDEX "ffm_merchize_sku_rules_tenant_id_store_code_product_kind_pe_key" ON "ffm_merchize_sku_rules"("tenant_id", "store_code", "product_kind", "personalized_mode", "size_key");
CREATE INDEX "ffm_merchize_sku_rules_tenant_id_store_code_product_kind_idx" ON "ffm_merchize_sku_rules"("tenant_id", "store_code", "product_kind");

CREATE INDEX "ffm_sync_logs_tenant_id_module_created_at_idx" ON "ffm_sync_logs"("tenant_id", "module", "created_at");
CREATE INDEX "ffm_sync_logs_tenant_id_batch_id_idx" ON "ffm_sync_logs"("tenant_id", "batch_id");

ALTER TABLE "ffm_google_credentials" ADD CONSTRAINT "ffm_google_credentials_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ffm_orders" ADD CONSTRAINT "ffm_orders_store_config_id_fkey" FOREIGN KEY ("store_config_id") REFERENCES "ffm_store_configs"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ffm_order_items" ADD CONSTRAINT "ffm_order_items_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "ffm_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ffm_order_items" ADD CONSTRAINT "ffm_order_items_factory_id_fkey" FOREIGN KEY ("factory_id") REFERENCES "ffm_factories"("id") ON DELETE SET NULL ON UPDATE CASCADE;
