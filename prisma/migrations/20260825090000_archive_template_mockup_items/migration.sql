ALTER TABLE "template_mockup_items"
ADD COLUMN "archived_at" TIMESTAMP(3);

CREATE INDEX "template_mockup_items_template_id_archived_at_idx"
ON "template_mockup_items"("template_id", "archived_at");
