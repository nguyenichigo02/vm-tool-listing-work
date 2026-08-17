import { describe, expect, it } from "vitest";
import {
  buildMonthlyResponseSummary,
  buildResponseSummary,
  classifyResponseMetric,
  createResponseMetricService,
  durationMsBetween,
  type ResponseCycleRepository,
  type ResponseCycleShape,
  type ResponseMetricShape,
} from "../src/lib/mailboxes/response-metrics";

function createFakeRepository(initialCycles: ResponseCycleShape[] = []) {
  const cycles = [...initialCycles];
  const snapshots = new Map<string, ResponseMetricShape>();
  let sequence = cycles.length;

  const repository: ResponseCycleRepository = {
    async findCurrentCycle(conversationId) {
      return cycles
        .filter((cycle) => cycle.conversationId === conversationId)
        .sort((left, right) => right.customerMessageAt.getTime() - left.customerMessageAt.getTime())[0] ?? null;
    },
    async findCycleByCustomerMessageLinkId(customerMessageLinkId) {
      return cycles.find((cycle) => cycle.customerMessageLinkId === customerMessageLinkId) ?? null;
    },
    async findCycleByAdminReplyMessageLinkId(adminReplyMessageLinkId) {
      return cycles.find((cycle) => cycle.adminReplyMessageLinkId === adminReplyMessageLinkId) ?? null;
    },
    async createPendingCycle(input) {
      const cycle: ResponseCycleShape = {
        id: `cycle-${++sequence}`,
        conversationId: input.conversationId,
        state: "PENDING",
        customerMessageLinkId: input.customerMessageLinkId ?? null,
        customerMessageAt: input.customerMessageAt,
        responseStartedAt: input.responseStartedAt,
        adminReplyMessageLinkId: null,
        adminReplyAt: null,
        adminReplyActorUserId: null,
        responseDurationMs: null,
      };
      cycles.push(cycle);
      return cycle;
    },
    async resetPendingCycle(input) {
      const cycle = cycles.find((candidate) => candidate.id === input.cycleId);
      if (!cycle) throw new Error("response_cycle_missing");
      Object.assign(cycle, {
        customerMessageLinkId: input.customerMessageLinkId ?? null,
        customerMessageAt: input.customerMessageAt,
        responseStartedAt: input.responseStartedAt,
      });
      return cycle;
    },
    async completePendingCycle(input) {
      const cycle = cycles.find((candidate) => candidate.id === input.cycleId);
      if (!cycle) return null;
      Object.assign(cycle, {
        state: "COMPLETED",
        adminReplyMessageLinkId: input.adminReplyMessageLinkId ?? null,
        adminReplyAt: input.repliedAt,
        adminReplyActorUserId: input.actorUserId,
        responseDurationMs: input.responseDurationMs,
      });
      return cycle;
    },
    async enrichCompletedCycle(input) {
      const cycle = cycles.find((candidate) => candidate.id === input.cycleId);
      if (!cycle) return null;
      cycle.adminReplyActorUserId = input.actorUserId;
      return cycle;
    },
    async saveCurrentSnapshot(snapshot) {
      snapshots.set(snapshot.conversationId, snapshot);
    },
    async listForSummary() {
      return [...snapshots.values()];
    },
    async listOverdue() {
      return [...snapshots.values()];
    },
    async rebuild() {
      return { examined: 0, written: 0, skipped: 0, replied: 0, nextCursorId: null, done: true };
    },
  };

  return { repository, cycles, snapshots };
}

describe("mailbox response cycles", () => {
  it("creates a pending cycle using the deferred Monday start", async () => {
    const fake = createFakeRepository();
    const service = createResponseMetricService(fake.repository);

    const result = await service.recordCustomerMessage({
      tenantId: "tenant-1",
      storeId: "store-1",
      mailboxId: "mailbox-1",
      conversationId: "conversation-1",
      customerMessageLinkId: "inbound-1",
      messageAt: new Date("2026-08-21T15:00:00.000Z"),
    });

    expect(result.action).toBe("CREATED");
    expect(fake.cycles[0]).toMatchObject({
      state: "PENDING",
      customerMessageLinkId: "inbound-1",
      responseStartedAt: new Date("2026-08-24T01:00:00.000Z"),
    });
    expect(fake.snapshots.get("conversation-1")).toMatchObject({
      responseStartedAt: new Date("2026-08-24T01:00:00.000Z"),
      latestAdminReplyAt: null,
      responseDurationMs: null,
    });
  });

  it("resets a pending cycle to the newest customer message", async () => {
    const fake = createFakeRepository();
    const service = createResponseMetricService(fake.repository);
    const base = {
      tenantId: "tenant-1",
      storeId: "store-1",
      mailboxId: "mailbox-1",
      conversationId: "conversation-1",
    };

    await service.recordCustomerMessage({ ...base, customerMessageLinkId: "inbound-1", messageAt: new Date("2026-08-17T09:00:00.000Z") });
    const result = await service.recordCustomerMessage({ ...base, customerMessageLinkId: "inbound-2", messageAt: new Date("2026-08-17T10:00:00.000Z") });

    expect(result.action).toBe("RESET");
    expect(fake.cycles).toHaveLength(1);
    expect(fake.cycles[0]).toMatchObject({
      customerMessageLinkId: "inbound-2",
      customerMessageAt: new Date("2026-08-17T10:00:00.000Z"),
      responseStartedAt: new Date("2026-08-17T10:00:00.000Z"),
    });
  });

  it("creates a new cycle after a completed cycle", async () => {
    const fake = createFakeRepository();
    const service = createResponseMetricService(fake.repository);
    const base = {
      tenantId: "tenant-1",
      storeId: "store-1",
      mailboxId: "mailbox-1",
      conversationId: "conversation-1",
    };

    await service.recordCustomerMessage({ ...base, customerMessageLinkId: "inbound-1", messageAt: new Date("2026-08-17T09:00:00.000Z") });
    await service.recordAdminReply({ conversationId: base.conversationId, adminReplyMessageLinkId: "outbound-1", actorUserId: "user-1", repliedAt: new Date("2026-08-17T10:00:00.000Z") });
    const result = await service.recordCustomerMessage({ ...base, customerMessageLinkId: "inbound-2", messageAt: new Date("2026-08-17T11:00:00.000Z") });

    expect(result.action).toBe("CREATED");
    expect(fake.cycles).toHaveLength(2);
    expect(fake.cycles.filter((cycle) => cycle.state === "PENDING")).toHaveLength(1);
  });

  it("does not extend a completed cycle with another admin message", async () => {
    const fake = createFakeRepository();
    const service = createResponseMetricService(fake.repository);
    await service.recordCustomerMessage({
      tenantId: "tenant-1", storeId: "store-1", mailboxId: "mailbox-1", conversationId: "conversation-1",
      customerMessageLinkId: "inbound-1", messageAt: new Date("2026-08-17T09:00:00.000Z"),
    });
    await service.recordAdminReply({ conversationId: "conversation-1", adminReplyMessageLinkId: "outbound-1", actorUserId: "user-1", repliedAt: new Date("2026-08-17T10:00:00.000Z") });
    const result = await service.recordAdminReply({ conversationId: "conversation-1", adminReplyMessageLinkId: "outbound-2", actorUserId: "user-2", repliedAt: new Date("2026-08-17T12:00:00.000Z") });

    expect(result.action).toBe("IGNORED");
    expect(fake.cycles[0].responseDurationMs).toBe(BigInt(3_600_000));
  });

  it("ignores duplicate and older inbound events", async () => {
    const fake = createFakeRepository();
    const service = createResponseMetricService(fake.repository);
    const base = { tenantId: "tenant-1", storeId: "store-1", mailboxId: "mailbox-1", conversationId: "conversation-1" };
    await service.recordCustomerMessage({ ...base, customerMessageLinkId: "inbound-2", messageAt: new Date("2026-08-17T10:00:00.000Z") });

    expect((await service.recordCustomerMessage({ ...base, customerMessageLinkId: "inbound-2", messageAt: new Date("2026-08-17T10:00:00.000Z") })).action).toBe("IGNORED");
    expect((await service.recordCustomerMessage({ ...base, customerMessageLinkId: "inbound-1", messageAt: new Date("2026-08-17T09:00:00.000Z") })).action).toBe("IGNORED");
    expect(fake.cycles).toHaveLength(1);
  });

  it("clamps an admin reply before the deferred start to zero", async () => {
    const fake = createFakeRepository();
    const service = createResponseMetricService(fake.repository);
    await service.recordCustomerMessage({
      tenantId: "tenant-1", storeId: "store-1", mailboxId: "mailbox-1", conversationId: "conversation-1",
      customerMessageLinkId: "inbound-1", messageAt: new Date("2026-08-21T15:00:00.000Z"),
    });
    await service.recordAdminReply({ conversationId: "conversation-1", adminReplyMessageLinkId: "outbound-1", actorUserId: null, repliedAt: new Date("2026-08-23T12:00:00.000Z") });

    expect(fake.cycles[0].responseDurationMs).toBe(BigInt(0));
  });

  it("enriches an actorless completed cycle without changing duration", async () => {
    const fake = createFakeRepository();
    const service = createResponseMetricService(fake.repository);
    await service.recordCustomerMessage({
      tenantId: "tenant-1", storeId: "store-1", mailboxId: "mailbox-1", conversationId: "conversation-1",
      customerMessageLinkId: "inbound-1", messageAt: new Date("2026-08-17T09:00:00.000Z"),
    });
    await service.recordAdminReply({ conversationId: "conversation-1", adminReplyMessageLinkId: "outbound-1", actorUserId: null, repliedAt: new Date("2026-08-17T10:00:00.000Z") });
    const result = await service.recordAdminReply({ conversationId: "conversation-1", adminReplyMessageLinkId: "outbound-1", actorUserId: "user-1", repliedAt: new Date("2026-08-17T10:00:00.000Z") });

    expect(result.action).toBe("ENRICHED");
    expect(fake.cycles[0]).toMatchObject({ adminReplyActorUserId: "user-1", responseDurationMs: BigInt(3_600_000) });
  });
});

describe("mailbox response metric summaries", () => {
  it("clamps pending age and classifies overdue state", () => {
    const now = new Date("2026-08-24T01:00:00.000Z");
    expect(classifyResponseMetric({
      responseStartedAt: new Date("2026-08-24T02:00:00.000Z"),
      latestAdminReplyAt: null,
      responseDurationMs: null,
    }, now)).toMatchObject({ ageMs: BigInt(0), overdue: false, replied: false });
  });

  it("groups by actual customer arrival month and reports cycle counts", () => {
    const summary = buildMonthlyResponseSummary([
      {
        customerMessageAt: new Date("2026-08-28T12:00:00Z"),
        responseStartedAt: new Date("2026-08-31T01:00:00Z"),
        latestAdminReplyAt: new Date("2026-09-01T02:00:00Z"),
        latestAdminReplyActorUserId: "user-1",
        responseDurationMs: BigInt(3_600_000),
      },
    ], new Date("2026-09-02T10:00:00Z"));

    expect(summary).toEqual([
      expect.objectContaining({ reportMonth: "2026-08", totalCycles: 1, completedCycles: 1 }),
    ]);
  });

  it("keeps the legacy duration helper non-negative", () => {
    expect(durationMsBetween(new Date("2026-06-01T13:00:00Z"), new Date("2026-06-01T10:00:00Z"))).toBe(BigInt(0));
  });

  it("averages only completed cycles", () => {
    const summary = buildResponseSummary("range", [
      {
        customerMessageAt: new Date("2026-06-01T10:00:00Z"),
        responseStartedAt: new Date("2026-06-01T10:00:00Z"),
        latestAdminReplyAt: new Date("2026-06-01T10:10:00Z"),
        latestAdminReplyActorUserId: "user-1",
        responseDurationMs: BigInt(600_000),
      },
      {
        customerMessageAt: new Date("2026-06-02T10:00:00Z"),
        responseStartedAt: new Date("2026-06-02T10:00:00Z"),
        latestAdminReplyAt: null,
        latestAdminReplyActorUserId: null,
        responseDurationMs: null,
      },
    ], new Date("2026-06-02T11:00:00Z"));

    expect(summary.totalCycles).toBe(2);
    expect(summary.completedCycles).toBe(1);
    expect(summary.averageResponseDurationMs).toBe(600_000);
  });
});
