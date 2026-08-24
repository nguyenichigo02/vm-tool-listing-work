ALTER TABLE "gmail_message_links"
  ADD COLUMN "attachments_scanned_at" TIMESTAMP(3);

CREATE TABLE "gmail_message_attachments" (
  "id" TEXT NOT NULL,
  "mailbox_id" TEXT NOT NULL,
  "gmail_message_link_id" TEXT NOT NULL,
  "part_path" TEXT NOT NULL,
  "filename" TEXT NOT NULL,
  "content_type" TEXT NOT NULL,
  "byte_size" INTEGER NOT NULL,
  "disposition" TEXT,
  "content_id" TEXT,
  "storage_path" TEXT,
  "state" TEXT NOT NULL DEFAULT 'AVAILABLE',
  "failure_code" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "gmail_message_attachments_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "gmail_message_attachments_gmail_message_link_id_part_path_key"
  ON "gmail_message_attachments"("gmail_message_link_id", "part_path");
CREATE INDEX "gmail_message_attachments_mailbox_id_state_idx"
  ON "gmail_message_attachments"("mailbox_id", "state");
ALTER TABLE "gmail_message_attachments"
  ADD CONSTRAINT "gmail_message_attachments_mailbox_id_fkey"
  FOREIGN KEY ("mailbox_id") REFERENCES "mailboxes"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "gmail_message_attachments"
  ADD CONSTRAINT "gmail_message_attachments_gmail_message_link_id_fkey"
  FOREIGN KEY ("gmail_message_link_id") REFERENCES "gmail_message_links"("id") ON DELETE CASCADE ON UPDATE CASCADE;
