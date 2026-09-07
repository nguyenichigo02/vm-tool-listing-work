import { describe, expect, it, vi } from "vitest";
import { enqueueMailboxCompose, type MailboxComposeJobPayload } from "./queue";

describe("compose queue", () => {
  it("uses a mailbox-scoped idempotency job ID and never retries SMTP", async () => {
    const add = vi.fn().mockResolvedValue({ id: "job-1" });
    const payload: MailboxComposeJobPayload = {
      tenantId: "tenant-1",
      actorUserId: "user-1",
      storeId: "store-1",
      mailboxId: "mailbox-1",
      idempotencyKey: "request-1",
      to: ["customer@example.com"],
      cc: [],
      bcc: [],
      subject: "Hello",
      text: "Message",
      attachments: [],
    };

    await enqueueMailboxCompose(payload, { add } as never);

    expect(add).toHaveBeenCalledWith("send-mailbox-message", payload, {
      jobId: "compose-mailbox-1-request-1",
      attempts: 1,
      removeOnComplete: 100,
      removeOnFail: 100,
    });
  });
});
