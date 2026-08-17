import { describe, expect, it, vi } from "vitest";
import { createResponseMetricService, type ResponseCycleRepository } from "./response-metrics";

describe("response cycle repository contract", () => {
  it("completes a current pending cycle through the injected repository", async () => {
    const current = {
      id: "cycle-1",
      conversationId: "conversation-1",
      state: "PENDING" as const,
      customerMessageLinkId: "inbound-1",
      customerMessageAt: new Date("2026-08-17T09:00:00.000Z"),
      responseStartedAt: new Date("2026-08-17T09:00:00.000Z"),
      adminReplyMessageLinkId: null,
      adminReplyAt: null,
      adminReplyActorUserId: null,
      responseDurationMs: null,
    };
    const completed = {
      ...current,
      state: "COMPLETED" as const,
      adminReplyMessageLinkId: "outbound-1",
      adminReplyAt: new Date("2026-08-17T10:00:00.000Z"),
      responseDurationMs: BigInt(3_600_000),
    };
    const repository: ResponseCycleRepository = {
      findCurrentCycle: vi.fn().mockResolvedValue(current),
      findCycleByCustomerMessageLinkId: vi.fn().mockResolvedValue(null),
      findCycleByAdminReplyMessageLinkId: vi.fn().mockResolvedValue(null),
      createPendingCycle: vi.fn(),
      resetPendingCycle: vi.fn(),
      completePendingCycle: vi.fn().mockResolvedValue(completed),
      enrichCompletedCycle: vi.fn(),
      saveCurrentSnapshot: vi.fn().mockResolvedValue(undefined),
      listForSummary: vi.fn(),
      listOverdue: vi.fn(),
      rebuild: vi.fn(),
    };

    const result = await createResponseMetricService(repository).recordAdminReply({
      conversationId: "conversation-1",
      adminReplyMessageLinkId: "outbound-1",
      actorUserId: "user-1",
      repliedAt: new Date("2026-08-17T10:00:00.000Z"),
    });

    expect(result.action).toBe("COMPLETED");
    expect(repository.completePendingCycle).toHaveBeenCalledWith(
      expect.objectContaining({
        cycleId: "cycle-1",
        responseDurationMs: BigInt(3_600_000),
      }),
    );
    expect(repository.saveCurrentSnapshot).toHaveBeenCalledTimes(1);
  });
});
