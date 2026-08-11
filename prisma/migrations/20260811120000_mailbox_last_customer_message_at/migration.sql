ALTER TABLE "mailbox_conversations"
  ADD COLUMN "last_customer_message_at" TIMESTAMP(3);

UPDATE "mailbox_conversations" AS conversation
SET "last_customer_message_at" = inbound."message_at"
FROM (
  SELECT
    "conversation_id",
    MAX(COALESCE("gmail_internal_date", "created_at")) AS "message_at"
  FROM "gmail_message_links"
  WHERE "direction" = 'INBOUND'
    AND "conversation_id" IS NOT NULL
  GROUP BY "conversation_id"
) AS inbound
WHERE conversation."id" = inbound."conversation_id";

CREATE INDEX "mailbox_conversations_mailbox_id_status_last_customer_message_at_idx"
  ON "mailbox_conversations"("mailbox_id", "status", "last_customer_message_at");
