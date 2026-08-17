CREATE TYPE "MailboxResponseCycleState" AS ENUM ('PENDING', 'COMPLETED');

ALTER TABLE "mailbox_response_metrics"
  ADD COLUMN "current_cycle_id" TEXT;

CREATE UNIQUE INDEX "mailbox_response_metrics_current_cycle_id_key"
  ON "mailbox_response_metrics"("current_cycle_id");

CREATE TABLE "mailbox_response_cycles" (
  "id" TEXT NOT NULL,
  "tenant_id" TEXT NOT NULL,
  "store_id" TEXT NOT NULL,
  "mailbox_id" TEXT NOT NULL,
  "conversation_id" TEXT NOT NULL,
  "state" "MailboxResponseCycleState" NOT NULL DEFAULT 'PENDING',
  "customer_message_link_id" TEXT,
  "customer_message_at" TIMESTAMP(3) NOT NULL,
  "response_started_at" TIMESTAMP(3) NOT NULL,
  "admin_reply_message_link_id" TEXT,
  "admin_reply_at" TIMESTAMP(3),
  "admin_reply_actor_user_id" TEXT,
  "response_duration_ms" BIGINT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "mailbox_response_cycles_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "mailbox_response_cycles_customer_message_link_id_key"
  ON "mailbox_response_cycles"("customer_message_link_id");

CREATE UNIQUE INDEX "mailbox_response_cycles_admin_reply_message_link_id_key"
  ON "mailbox_response_cycles"("admin_reply_message_link_id");

CREATE INDEX "mailbox_response_cycles_conversation_id_customer_message_at_idx"
  ON "mailbox_response_cycles"("conversation_id", "customer_message_at");

CREATE INDEX "mailbox_response_cycles_mailbox_id_customer_message_at_idx"
  ON "mailbox_response_cycles"("mailbox_id", "customer_message_at");

CREATE INDEX "mailbox_response_cycles_tenant_id_state_response_started_at_idx"
  ON "mailbox_response_cycles"("tenant_id", "state", "response_started_at");

ALTER TABLE "mailbox_response_metrics"
  ADD CONSTRAINT "mailbox_response_metrics_current_cycle_id_fkey"
  FOREIGN KEY ("current_cycle_id") REFERENCES "mailbox_response_cycles"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "mailbox_response_cycles"
  ADD CONSTRAINT "mailbox_response_cycles_tenant_id_fkey"
  FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "mailbox_response_cycles"
  ADD CONSTRAINT "mailbox_response_cycles_store_id_fkey"
  FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "mailbox_response_cycles"
  ADD CONSTRAINT "mailbox_response_cycles_mailbox_id_fkey"
  FOREIGN KEY ("mailbox_id") REFERENCES "mailboxes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "mailbox_response_cycles"
  ADD CONSTRAINT "mailbox_response_cycles_conversation_id_fkey"
  FOREIGN KEY ("conversation_id") REFERENCES "mailbox_conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "mailbox_response_cycles"
  ADD CONSTRAINT "mailbox_response_cycles_customer_message_link_id_fkey"
  FOREIGN KEY ("customer_message_link_id") REFERENCES "gmail_message_links"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "mailbox_response_cycles"
  ADD CONSTRAINT "mailbox_response_cycles_admin_reply_message_link_id_fkey"
  FOREIGN KEY ("admin_reply_message_link_id") REFERENCES "gmail_message_links"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "mailbox_response_cycles"
  ADD CONSTRAINT "mailbox_response_cycles_admin_reply_actor_user_id_fkey"
  FOREIGN KEY ("admin_reply_actor_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
