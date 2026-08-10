CREATE TYPE "SalesTargetScope" AS ENUM ('WORKSPACE', 'STORE');

CREATE TYPE "SalesTargetPeriodType" AS ENUM ('MONTH', 'QUARTER');

CREATE TABLE "sales_targets" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "scope" "SalesTargetScope" NOT NULL,
    "scope_key" TEXT NOT NULL,
    "store_id" TEXT,
    "period_type" "SalesTargetPeriodType" NOT NULL,
    "period_start" DATE NOT NULL,
    "period_end" DATE NOT NULL,
    "currency_code" TEXT NOT NULL,
    "target_amount" DECIMAL(14,2) NOT NULL,
    "created_by" TEXT,
    "updated_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "sales_targets_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "sales_targets_tenant_id_scope_key_period_type_period_start_key"
  ON "sales_targets"("tenant_id", "scope_key", "period_type", "period_start");

CREATE INDEX "sales_targets_tenant_id_period_type_period_start_idx"
  ON "sales_targets"("tenant_id", "period_type", "period_start");

CREATE INDEX "sales_targets_store_id_period_type_period_start_idx"
  ON "sales_targets"("store_id", "period_type", "period_start");

ALTER TABLE "sales_targets"
  ADD CONSTRAINT "sales_targets_tenant_id_fkey"
  FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "sales_targets"
  ADD CONSTRAINT "sales_targets_store_id_fkey"
  FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE CASCADE ON UPDATE CASCADE;
