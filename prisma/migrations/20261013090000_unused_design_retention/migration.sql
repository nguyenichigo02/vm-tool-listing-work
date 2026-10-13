-- Separate new unused-design manifests from pre-existing wizard/design purges.
ALTER TABLE "design_asset_purges" ADD COLUMN "track" TEXT NOT NULL DEFAULT 'legacy';
