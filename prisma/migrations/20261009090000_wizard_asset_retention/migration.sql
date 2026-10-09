-- Keep the already-released design migration unchanged. Some installations may
-- already have this column from the interim branch; support both upgrade paths.
ALTER TABLE "design_asset_purges" ADD COLUMN IF NOT EXISTS "purge_drafts" BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE "wizard_drafts"
  ADD COLUMN "asset_retention_state" "DesignAssetRetentionState" NOT NULL DEFAULT 'RETAINED',
  ADD COLUMN "assets_purged_at" TIMESTAMP(3),
  ADD COLUMN "retention_snapshot" JSONB;

CREATE INDEX "wizard_drafts_asset_retention_state_id_idx" ON "wizard_drafts"("asset_retention_state", "id");

CREATE TABLE "wizard_asset_purges" (
  "wizard_draft_id" TEXT NOT NULL PRIMARY KEY,
  "track" TEXT NOT NULL,
  "source_keys" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "deleted_keys" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "design_ids" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "mockup_library_ids" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "lease_token" TEXT,
  "lease_expires_at" TIMESTAMP(3),
  "last_error" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "wizard_asset_purges_wizard_draft_id_fkey" FOREIGN KEY ("wizard_draft_id") REFERENCES "wizard_drafts"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "wizard_asset_purges_lease_expires_at_idx" ON "wizard_asset_purges"("lease_expires_at");
