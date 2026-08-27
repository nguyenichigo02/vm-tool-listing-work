import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findMailbox: vi.fn(),
  findConversation: vi.fn(),
  findLabels: vi.fn(),
  createLabelOperation: vi.fn(),
}));

vi.mock("@/lib/auth/guards", () => ({
  requireFeature: vi.fn().mockResolvedValue({
    response: null,
    session: { id: "user-1", tenantId: "tenant-1" },
  }),
}));

vi.mock("@/lib/audit", () => ({ logAudit: vi.fn() }));

vi.mock("@/lib/db", () => ({
  prisma: {
    mailbox: { findFirst: mocks.findMailbox },
    mailboxConversation: { findFirst: mocks.findConversation },
    gmailLabel: { findMany: mocks.findLabels },
  },
}));

vi.mock("@/lib/mailboxes/labels", () => ({
  createArchiveOperation: vi.fn(),
  createLabelOperation: mocks.createLabelOperation,
  normalizeGmailLabelName: (name: string) => name.trim().toLowerCase(),
}));

vi.mock("@/lib/rt/provisioning", () => ({ provisionMailbox: vi.fn() }));

import { PUT } from "../src/app/api/mailbox-proxy/[...path]/route";

const mailbox = {
  id: "mailbox-1",
  tenantId: "tenant-1",
  storeId: "store-1",
  email: "support@example.com",
  isActive: true,
  rtQueueId: 42,
  labels: [{ id: "label-1", name: "REPLACE/REFUND", type: "USER", state: "ACTIVE" }],
};

function labelRequest(conversationToken: string) {
  return {
    request: new NextRequest(`http://localhost/api/mailbox-proxy/conversations/${conversationToken}/labels`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        storeId: "store-1",
        mailboxId: "mailbox-1",
        labelIds: ["label-1"],
      }),
    }),
    context: {
      params: Promise.resolve({ path: ["conversations", conversationToken, "labels"] }),
    },
  };
}

describe("mailbox conversation label route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findMailbox.mockResolvedValue(mailbox);
    mocks.findLabels.mockResolvedValue([
      { id: "label-1", name: "REPLACE/REFUND", type: "USER", state: "ACTIVE" },
    ]);
    mocks.createLabelOperation.mockResolvedValue({ id: "operation-1", state: "PENDING" });
  });

  it("replaces labels for a Gmail-only conversation token", async () => {
    mocks.findConversation.mockImplementation(async ({ where }: { where: Record<string, unknown> }) => {
      if (where.mailboxId !== "mailbox-1" || where.id !== "conversation-1") return null;
      return { id: "conversation-1", rtTicketId: null, labels: [] };
    });
    const { request, context } = labelRequest("gmail:conversation-1");

    const response = await PUT(request, context);

    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({
      operations: [{ id: "operation-1", state: "PENDING" }],
      state: "PENDING",
    });
  });

  it("keeps replacing labels for a legacy numeric RT conversation", async () => {
    mocks.findConversation.mockImplementation(async ({ where }: { where: Record<string, unknown> }) => {
      if (where.mailboxId !== "mailbox-1" || where.rtTicketId !== 30474) return null;
      return { id: "conversation-2", rtTicketId: 30474, labels: [] };
    });
    const { request, context } = labelRequest("30474");

    const response = await PUT(request, context);

    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({
      operations: [{ id: "operation-1", state: "PENDING" }],
      state: "PENDING",
    });
  });
});
