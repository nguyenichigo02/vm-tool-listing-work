-- Listing-only mockup assignments. These rows intentionally do not reference
-- store_mockup_templates so a one-off color experiment cannot mutate a preset.
CREATE TABLE "wizard_draft_mockup_items" (
  "id" TEXT NOT NULL,
  "wizard_draft_id" TEXT NOT NULL,
  "mockup_id" TEXT NOT NULL,
  "color_id" TEXT NOT NULL,
  "is_primary" BOOLEAN NOT NULL DEFAULT false,
  "sort_order" INTEGER NOT NULL DEFAULT 0,
  "composite_region_px" JSONB,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "wizard_draft_mockup_items_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "wizard_draft_mockup_items"
  ADD CONSTRAINT "wizard_draft_mockup_items_wizard_draft_id_fkey"
  FOREIGN KEY ("wizard_draft_id") REFERENCES "wizard_drafts"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "wizard_draft_mockup_items"
  ADD CONSTRAINT "wizard_draft_mockup_items_mockup_id_fkey"
  FOREIGN KEY ("mockup_id") REFERENCES "mockup_library_items"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "wizard_draft_mockup_items"
  ADD CONSTRAINT "wizard_draft_mockup_items_color_id_fkey"
  FOREIGN KEY ("color_id") REFERENCES "store_colors"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

CREATE UNIQUE INDEX "wizard_draft_mockup_items_wizard_draft_id_mockup_id_color_id_key"
  ON "wizard_draft_mockup_items"("wizard_draft_id", "mockup_id", "color_id");

CREATE INDEX "wizard_draft_mockup_items_wizard_draft_id_color_id_idx"
  ON "wizard_draft_mockup_items"("wizard_draft_id", "color_id");

CREATE INDEX "wizard_draft_mockup_items_mockup_id_idx"
  ON "wizard_draft_mockup_items"("mockup_id");
