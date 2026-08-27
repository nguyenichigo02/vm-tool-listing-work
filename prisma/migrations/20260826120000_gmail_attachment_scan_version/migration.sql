ALTER TABLE "gmail_message_links"
ADD COLUMN "attachment_scan_version" INTEGER NOT NULL DEFAULT 0;

-- For a very large production table, this index can be pre-created with
-- CREATE INDEX CONCURRENTLY before `prisma migrate deploy`.
CREATE INDEX IF NOT EXISTS "gmail_message_links_attachment_scan_version_conversation_id_idx"
ON "gmail_message_links"("attachment_scan_version", "conversation_id");
