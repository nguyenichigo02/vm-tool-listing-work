-- AlterTable
ALTER TABLE "gmail_message_links"
ADD COLUMN IF NOT EXISTS "from_name" TEXT,
ADD COLUMN IF NOT EXISTS "from_email" TEXT,
ADD COLUMN IF NOT EXISTS "to_name" TEXT,
ADD COLUMN IF NOT EXISTS "to_email" TEXT;
