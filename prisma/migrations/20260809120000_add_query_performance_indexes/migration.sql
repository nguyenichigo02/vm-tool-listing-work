-- On very large production tables, these indexes can be pre-created with
-- CREATE INDEX CONCURRENTLY before `prisma migrate deploy`. IF NOT EXISTS
-- lets the migration safely recognize those online-created indexes.
CREATE INDEX IF NOT EXISTS "listings_tenant_id_store_id_printify_product_id_idx"
  ON "listings"("tenant_id", "store_id", "printify_product_id");

CREATE INDEX IF NOT EXISTS "listing_variants_printify_variant_id_listing_id_idx"
  ON "listing_variants"("printify_variant_id", "listing_id");

CREATE INDEX IF NOT EXISTS "listing_variants_sku_listing_id_idx"
  ON "listing_variants"("sku", "listing_id");

CREATE INDEX IF NOT EXISTS "orders_tenant_id_listing_id_idx"
  ON "orders"("tenant_id", "listing_id");

CREATE INDEX IF NOT EXISTS "mailbox_conversations_mailbox_id_is_unread_idx"
  ON "mailbox_conversations"("mailbox_id", "is_unread");

CREATE INDEX IF NOT EXISTS "gmail_message_links_mailbox_id_conversation_id_gmail_internal_date_idx"
  ON "gmail_message_links"("mailbox_id", "conversation_id", "gmail_internal_date");

CREATE INDEX IF NOT EXISTS "gmail_label_operations_mailbox_id_state_type_idx"
  ON "gmail_label_operations"("mailbox_id", "state", "type");
