ALTER TABLE "wizard_drafts"
ADD COLUMN "printify_asset_version" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "wizard_draft_designs"
ADD COLUMN "printify_asset_version" INTEGER NOT NULL DEFAULT 0;
