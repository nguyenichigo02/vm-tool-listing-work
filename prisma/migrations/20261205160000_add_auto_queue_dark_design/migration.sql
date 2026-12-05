-- AlterTable
ALTER TABLE "auto_queue_items" ADD COLUMN IF NOT EXISTS "dark_design_id" TEXT;

-- CreateIndex
CREATE INDEX IF NOT EXISTS "auto_queue_items_dark_design_id_idx" ON "auto_queue_items"("dark_design_id");

-- AddForeignKey
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'auto_queue_items_dark_design_id_fkey'
    ) THEN
        ALTER TABLE "auto_queue_items"
        ADD CONSTRAINT "auto_queue_items_dark_design_id_fkey"
        FOREIGN KEY ("dark_design_id") REFERENCES "designs"("id") ON DELETE SET NULL ON UPDATE CASCADE;
    END IF;
END $$;
