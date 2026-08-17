import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("mailbox response metric schema", () => {
  const schema = readFileSync("prisma/schema.prisma", "utf8");
  const migration = readFileSync(
    "prisma/migrations/20260817120000_mailbox_response_cycles/migration.sql",
    "utf8",
  );

  it("adds a durable response metric model and internal Gmail dates", () => {
    expect(schema).toMatch(/model MailboxResponseMetric/);
    expect(schema).toMatch(/responseStartedAt\s+DateTime\s+@map\("response_started_at"\)/);
    expect(schema).toMatch(/latestAdminReplyAt\s+DateTime\?\s+@map\("latest_admin_reply_at"\)/);
    expect(schema).toMatch(/latestAdminReplyActorUserId\s+String\?\s+@map\("latest_admin_reply_actor_user_id"\)/);
    expect(schema).toMatch(/latestAdminReplyActor\s+User\?\s+@relation/);
    expect(schema).toMatch(/responseDurationMs\s+BigInt\?\s+@map\("response_duration_ms"\)/);
    expect(schema).toMatch(/responseMetric\s+MailboxResponseMetric\?/);
    expect(schema).toMatch(/gmailInternalDate\s+DateTime\?\s+@map\("gmail_internal_date"\)/);
    expect(schema).toMatch(/enum MailboxResponseCycleState/);
    expect(schema).toMatch(/model MailboxResponseCycle/);
    expect(schema).toMatch(/customerMessageAt\s+DateTime\s+@map\("customer_message_at"\)/);
    expect(schema).toMatch(/currentCycleId\s+String\?\s+@unique\s+@map\("current_cycle_id"\)/);
    expect(schema).toMatch(/currentSnapshot\s+MailboxResponseMetric\?\s+@relation\("MailboxResponseCurrentSnapshot"\)/);
    expect(schema).toMatch(/customerMessageLinkId\s+String\?(?:\s+@unique)?\s+@map\("customer_message_link_id"\)/);
    expect(schema).toMatch(/adminReplyMessageLinkId\s+String\?(?:\s+@unique)?\s+@map\("admin_reply_message_link_id"\)/);
  });

  it("creates the table and reporting indexes", () => {
    expect(migration).toContain("CREATE TYPE \"MailboxResponseCycleState\"");
    expect(migration).toContain("CREATE TABLE \"mailbox_response_cycles\"");
    expect(migration).toContain("\"customer_message_at\" TIMESTAMP(3) NOT NULL");
    expect(migration).toContain("\"response_started_at\" TIMESTAMP(3) NOT NULL");
    expect(migration).toContain("\"admin_reply_at\" TIMESTAMP(3)");
    expect(migration).toContain("\"response_duration_ms\" BIGINT");
    expect(migration).toContain("CREATE INDEX \"mailbox_response_cycles_conversation_id_customer_message_at_idx\"");
    expect(migration).toContain("CREATE INDEX \"mailbox_response_cycles_mailbox_id_customer_message_at_idx\"");
    expect(migration).toContain("CREATE UNIQUE INDEX \"mailbox_response_cycles_admin_reply_message_link_id_key\"");
    expect(migration).toContain(
      'ALTER TABLE "mailbox_response_metrics"\n  ADD COLUMN "current_cycle_id" TEXT',
    );
  });
});
