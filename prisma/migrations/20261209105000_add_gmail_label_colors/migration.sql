-- AlterTable
ALTER TABLE "gmail_labels"
ADD COLUMN IF NOT EXISTS "background_color" TEXT,
ADD COLUMN IF NOT EXISTS "text_color" TEXT;
