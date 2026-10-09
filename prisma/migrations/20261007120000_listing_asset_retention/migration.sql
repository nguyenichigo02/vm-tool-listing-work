CREATE TYPE "DesignAssetRetentionState" AS ENUM ('RETAINED', 'PURGING', 'PURGED');

ALTER TABLE "designs"
  ADD COLUMN "asset_retention_state" "DesignAssetRetentionState" NOT NULL DEFAULT 'RETAINED',
  ADD COLUMN "assets_purged_at" TIMESTAMP(3);

CREATE INDEX "designs_status_asset_retention_state_id_idx"
  ON "designs"("status", "asset_retention_state", "id");

CREATE TABLE "design_asset_purges" (
  "design_id" TEXT NOT NULL,
  "source_keys" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "deleted_keys" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "purge_drafts" BOOLEAN NOT NULL DEFAULT FALSE,
  "lease_token" TEXT,
  "lease_expires_at" TIMESTAMP(3),
  "last_error" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "design_asset_purges_pkey" PRIMARY KEY ("design_id"),
  CONSTRAINT "design_asset_purges_design_id_fkey"
    FOREIGN KEY ("design_id") REFERENCES "designs"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "design_asset_purges_lease_expires_at_idx"
  ON "design_asset_purges"("lease_expires_at");

ALTER TABLE "mockup_images"
  ADD COLUMN "thumbnail_path" TEXT;
