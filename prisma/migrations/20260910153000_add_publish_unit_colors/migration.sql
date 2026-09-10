ALTER TABLE "wizard_draft_designs"
  ADD COLUMN "enabled_color_ids" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

ALTER TABLE "wizard_draft_design_pairs"
  ADD COLUMN "enabled_color_ids" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

-- Preserve the legacy behavior for every existing draft. Pair rows own the
-- selection for paired listings; draft-design rows own it when independent.
UPDATE "wizard_draft_designs" AS wdd
SET "enabled_color_ids" = wd."enabled_color_ids"
FROM "wizard_drafts" AS wd
WHERE wd."id" = wdd."wizard_draft_id";

UPDATE "wizard_draft_design_pairs" AS wdp
SET "enabled_color_ids" = wd."enabled_color_ids"
FROM "wizard_drafts" AS wd
WHERE wd."id" = wdp."wizard_draft_id";
