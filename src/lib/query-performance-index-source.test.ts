import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const schema = readFileSync("prisma/schema.prisma", "utf8");
const migration = readFileSync(
  "prisma/migrations/20260809121000_add_mailbox_search_trigram_indexes/migration.sql",
  "utf8",
);

describe("production query performance indexes", () => {
  it("indexes Inkhub listing matching keys", () => {
    expect(schema).toContain("@@index([printifyVariantId, listingId])");
    expect(schema).toContain("@@index([sku, listingId])");
    expect(schema).toContain("@@index([tenantId, storeId, printifyProductId])");
    expect(schema).toContain("@@index([tenantId, listingId])");
  });

  it("indexes mailbox count and sync access paths", () => {
    expect(schema).toContain("@@index([mailboxId, isUnread])");
    expect(schema).toContain("@@index([mailboxId, conversationId, gmailInternalDate])");
    expect(schema).toContain("@@index([mailboxId, state, type])");
  });

  it("adds trigram indexes for large mailbox substring searches", () => {
    expect(migration).toContain("CREATE EXTENSION IF NOT EXISTS pg_trgm");
    expect(migration).toContain("mailbox_conversations_subject_trgm_idx");
    expect(migration).toContain("mailbox_conversations_latest_message_preview_trgm_idx");
    expect(migration).toContain("gin_trgm_ops");
  });
});
