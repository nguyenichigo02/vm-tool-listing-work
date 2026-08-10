CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- Prisma's case-insensitive `contains` filters compile to ILIKE substring
-- predicates. Trigram indexes keep mailbox search bounded as conversations grow.
-- For a very large production table, pre-create these two indexes with
-- CREATE INDEX CONCURRENTLY and let this migration's IF NOT EXISTS clauses
-- become no-ops during deploy.
CREATE INDEX IF NOT EXISTS "mailbox_conversations_subject_trgm_idx"
  ON "mailbox_conversations" USING GIN ("subject" gin_trgm_ops);

CREATE INDEX IF NOT EXISTS "mailbox_conversations_latest_message_preview_trgm_idx"
  ON "mailbox_conversations" USING GIN ("latest_message_preview" gin_trgm_ops);
