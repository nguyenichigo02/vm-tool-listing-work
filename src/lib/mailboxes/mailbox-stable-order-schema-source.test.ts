import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("mailbox stable reply order schema", () => {
  const schema = readFileSync("prisma/schema.prisma", "utf8");
  const migration = readFileSync(
    "prisma/migrations/20260811120000_mailbox_last_customer_message_at/migration.sql",
    "utf8",
  );

  it("stores and indexes the latest customer message", () => {
    expect(schema).toMatch(
      /lastCustomerMessageAt\s+DateTime\?\s+@map\("last_customer_message_at"\)/,
    );
    expect(schema).toContain(
      "@@index([mailboxId, status, lastCustomerMessageAt])",
    );
    expect(migration).toContain(
      'ADD COLUMN "last_customer_message_at" TIMESTAMP(3)',
    );
  });

  it("backfills only inbound Gmail links", () => {
    expect(migration).toContain('WHERE "direction" = \'INBOUND\'');
    expect(migration).toContain(
      'MAX(COALESCE("gmail_internal_date", "created_at"))',
    );
  });
});
