import type { Prisma } from "@prisma/client";
import { formatInTimeZone } from "date-fns-tz";
import { prisma } from "@/lib/db";
import {
  effectiveResponseStartAt,
  elapsedResponseMs,
  MAILBOX_RESPONSE_TIME_ZONE,
} from "./response-time-policy";

export const RESPONSE_OVERDUE_THRESHOLD_MS = 24 * 60 * 60 * 1000;

export type ResponseCycleState = "PENDING" | "COMPLETED";

export interface ResponseCycleShape {
  id: string;
  tenantId?: string;
  storeId?: string;
  mailboxId?: string;
  conversationId: string;
  state: ResponseCycleState;
  customerMessageLinkId: string | null;
  customerMessageAt: Date;
  responseStartedAt: Date;
  adminReplyMessageLinkId: string | null;
  adminReplyAt: Date | null;
  adminReplyActorUserId: string | null;
  responseDurationMs: bigint | null;
}

export interface ResponseMetricShape {
  conversationId?: string;
  customerMessageAt?: Date | null;
  responseStartedAt: Date;
  latestAdminReplyAt: Date | null;
  latestAdminReplyActorUserId?: string | null;
  responseDurationMs: bigint | null;
  state?: ResponseCycleState;
  currentCycleId?: string | null;
  startDeferred?: boolean;
  isCurrent?: boolean;
  conversation?: {
    rtTicketId: number | null;
    subject: string | null;
    senderName: string | null;
    senderEmail: string | null;
  } | null;
}

export interface CurrentResponseSnapshot extends ResponseMetricShape {
  conversationId: string;
  tenantId: string;
  storeId: string;
  mailboxId: string;
  currentCycleId: string;
  customerMessageAt: Date;
  state: ResponseCycleState;
}

export interface ResponseCycleRepository {
  withTransaction?<T>(work: (repository: ResponseCycleRepository) => Promise<T>): Promise<T>;
  findCurrentCycle(conversationId: string): Promise<ResponseCycleShape | null>;
  findCycleByCustomerMessageLinkId(
    customerMessageLinkId: string,
  ): Promise<ResponseCycleShape | null>;
  findCycleByAdminReplyMessageLinkId(
    adminReplyMessageLinkId: string,
  ): Promise<ResponseCycleShape | null>;
  createPendingCycle(input: {
    tenantId: string;
    storeId: string;
    mailboxId: string;
    conversationId: string;
    customerMessageLinkId?: string | null;
    customerMessageAt: Date;
    responseStartedAt: Date;
  }): Promise<ResponseCycleShape>;
  resetPendingCycle(input: {
    cycleId: string;
    customerMessageLinkId?: string | null;
    customerMessageAt: Date;
    responseStartedAt: Date;
  }): Promise<ResponseCycleShape>;
  completePendingCycle(input: {
    cycleId: string;
    adminReplyMessageLinkId?: string | null;
    actorUserId: string | null;
    repliedAt: Date;
    responseDurationMs: bigint;
  }): Promise<ResponseCycleShape | null>;
  enrichCompletedCycle(input: {
    cycleId: string;
    actorUserId: string;
  }): Promise<ResponseCycleShape | null>;
  saveCurrentSnapshot(snapshot: CurrentResponseSnapshot): Promise<void>;
  listForSummary(input: {
    tenantId: string;
    storeId?: string;
    mailboxId?: string;
    from?: Date;
    to?: Date;
  }): Promise<ResponseMetricShape[]>;
  listOverdue(input: {
    tenantId: string;
    storeId?: string;
    mailboxId?: string;
    now: Date;
    thresholdMs: number;
  }): Promise<ResponseMetricShape[]>;
  rebuild(input: {
    tenantId?: string;
    mailboxId?: string;
    limit?: number;
    cursorId?: string;
    batchSize?: number;
    minArticles?: number;
    onlyMissingDuration?: boolean;
    repliedOnly?: boolean;
    progressEvery?: number;
    dryRun: boolean;
  }): Promise<{
    examined: number;
    written: number;
    skipped: number;
    replied: number;
    created?: number;
    completed?: number;
    pending?: number;
    failures?: number;
    nextCursorId?: string | null;
    done?: boolean;
  }>;
}

export type ResponseMetricRepository = ResponseCycleRepository;

export interface ResponseRebuildEvent {
  tenantId: string;
  storeId: string;
  mailboxId: string;
  conversationId: string;
  sourceId: string;
  direction: "INBOUND" | "OUTBOUND";
  messageAt: Date;
}

export type ResponseMetricService = Pick<
  ReturnType<typeof createResponseMetricService>,
  "recordCustomerMessage" | "recordAdminReply"
>;

async function inResponseTransaction<T>(
  repository: ResponseCycleRepository,
  work: (repository: ResponseCycleRepository) => Promise<T>,
): Promise<T> {
  return repository.withTransaction ? repository.withTransaction(work) : work(repository);
}

export function durationMsBetween(start: Date, end: Date): bigint {
  return elapsedResponseMs(start, end);
}

export function latestReplyAfterStart(repliedAt: Date[], responseStartedAt: Date): Date | null {
  return (
    repliedAt
      .filter((date) => date.getTime() >= responseStartedAt.getTime())
      .sort((left, right) => right.getTime() - left.getTime())[0] ?? null
  );
}

export function classifyResponseMetric(metric: ResponseMetricShape, now = new Date()) {
  const ageMs = metric.responseDurationMs ?? elapsedResponseMs(metric.responseStartedAt, now);
  return {
    ageMs,
    overdue: ageMs > BigInt(RESPONSE_OVERDUE_THRESHOLD_MS),
    replied: metric.latestAdminReplyAt !== null,
  };
}

function reportMonthFor(metric: ResponseMetricShape): string {
  return formatInTimeZone(
    metric.customerMessageAt ?? metric.responseStartedAt,
    MAILBOX_RESPONSE_TIME_ZONE,
    "yyyy-MM",
  );
}

export function buildResponseSummary(
  reportMonth: string,
  rows: ResponseMetricShape[],
  now = new Date(),
) {
  const replied = rows.filter((row) => row.latestAdminReplyAt !== null);
  const completedDurations = replied.map((row) => Number(row.responseDurationMs ?? BigInt(0)));
  const actorMap = new Map<
    string,
    {
      actorUserId: string;
      repliedConversations: number;
      averageResponseDurationMs: number | null;
    } & { totalDurationMs: number }
  >();
  for (const row of replied) {
    const actorUserId = row.latestAdminReplyActorUserId ?? "unassigned";
    const current = actorMap.get(actorUserId) ?? {
      actorUserId,
      repliedConversations: 0,
      averageResponseDurationMs: null,
      totalDurationMs: 0,
    };
    current.repliedConversations += 1;
    current.totalDurationMs += Number(row.responseDurationMs ?? BigInt(0));
    actorMap.set(actorUserId, current);
  }
  const pendingRows = rows.filter(
    (row) => row.latestAdminReplyAt === null && row.isCurrent !== false,
  );
  const overdueCount =
    rows.filter(
      (row) => row.latestAdminReplyAt !== null && classifyResponseMetric(row, now).overdue,
    ).length + pendingRows.filter((row) => classifyResponseMetric(row, now).overdue).length;
  return {
    reportMonth,
    totalCycles: rows.length,
    completedCycles: replied.length,
    pendingConversations: pendingRows.length,
    overdueCycles: overdueCount,
    totalConversations: rows.length,
    repliedConversations: replied.length,
    unrepliedConversations: pendingRows.length,
    overdueConversations: overdueCount,
    averageResponseDurationMs: completedDurations.length
      ? Math.round(
          completedDurations.reduce((sum, value) => sum + value, 0) / completedDurations.length,
        )
      : null,
    maxResponseDurationMs: completedDurations.length ? Math.max(...completedDurations) : null,
    oldestPendingAgeMs:
      pendingRows
        .map((row) => Number(elapsedResponseMs(row.responseStartedAt, now)))
        .sort((left, right) => right - left)[0] ?? null,
    actorBreakdown: [...actorMap.values()].map((actor) => ({
      actorUserId: actor.actorUserId,
      repliedConversations: actor.repliedConversations,
      averageResponseDurationMs: actor.repliedConversations
        ? Math.round(actor.totalDurationMs / actor.repliedConversations)
        : null,
    })),
  };
}

export function buildMonthlyResponseSummary(metrics: ResponseMetricShape[], now = new Date()) {
  const grouped = new Map<string, ResponseMetricShape[]>();
  for (const metric of metrics) {
    const month = reportMonthFor(metric);
    grouped.set(month, [...(grouped.get(month) ?? []), metric]);
  }
  return [...grouped.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([reportMonth, rows]) => buildResponseSummary(reportMonth, rows, now));
}

function snapshotForCycle(cycle: ResponseCycleShape): CurrentResponseSnapshot {
  return {
    conversationId: cycle.conversationId,
    tenantId: cycle.tenantId ?? "",
    storeId: cycle.storeId ?? "",
    mailboxId: cycle.mailboxId ?? "",
    currentCycleId: cycle.id,
    customerMessageAt: cycle.customerMessageAt,
    responseStartedAt: cycle.responseStartedAt,
    latestAdminReplyAt: cycle.state === "COMPLETED" ? cycle.adminReplyAt : null,
    latestAdminReplyActorUserId: cycle.state === "COMPLETED" ? cycle.adminReplyActorUserId : null,
    responseDurationMs: cycle.state === "COMPLETED" ? cycle.responseDurationMs : null,
    state: cycle.state,
    startDeferred: cycle.responseStartedAt.getTime() > cycle.customerMessageAt.getTime(),
  };
}

export function createResponseMetricService(repository: ResponseCycleRepository) {
  return {
    async recordCustomerMessage(input: {
      tenantId: string;
      storeId: string;
      mailboxId: string;
      conversationId: string;
      customerMessageLinkId?: string | null;
      messageAt: Date;
    }) {
      return inResponseTransaction(repository, async (transactionRepository) => {
        if (input.customerMessageLinkId) {
          const duplicate = await transactionRepository.findCycleByCustomerMessageLinkId(
            input.customerMessageLinkId,
          );
          if (duplicate) return { action: "IGNORED" as const, cycle: duplicate };
        }
        const current = await transactionRepository.findCurrentCycle(input.conversationId);
        if (current && input.messageAt.getTime() <= current.customerMessageAt.getTime()) {
          return { action: "IGNORED" as const, cycle: current };
        }
        const responseStartedAt = effectiveResponseStartAt(input.messageAt);
        const cycle =
          current?.state === "PENDING"
            ? await transactionRepository.resetPendingCycle({
                cycleId: current.id,
                customerMessageLinkId: input.customerMessageLinkId,
                customerMessageAt: input.messageAt,
                responseStartedAt,
              })
            : await transactionRepository.createPendingCycle({
                tenantId: input.tenantId,
                storeId: input.storeId,
                mailboxId: input.mailboxId,
                conversationId: input.conversationId,
                customerMessageLinkId: input.customerMessageLinkId,
                customerMessageAt: input.messageAt,
                responseStartedAt,
              });
        const snapshot = snapshotForCycle({
          ...cycle,
          tenantId: input.tenantId,
          storeId: input.storeId,
          mailboxId: input.mailboxId,
        });
        await transactionRepository.saveCurrentSnapshot(snapshot);
        return {
          action: current?.state === "PENDING" ? ("RESET" as const) : ("CREATED" as const),
          cycle,
        };
      });
    },
    async recordAdminReply(input: {
      conversationId: string;
      adminReplyMessageLinkId?: string | null;
      actorUserId: string | null;
      repliedAt: Date;
    }) {
      return inResponseTransaction(repository, async (transactionRepository) => {
        const duplicate = input.adminReplyMessageLinkId
          ? await transactionRepository.findCycleByAdminReplyMessageLinkId(
              input.adminReplyMessageLinkId,
            )
          : null;
        if (duplicate) {
          if (
            duplicate.state === "COMPLETED" &&
            !duplicate.adminReplyActorUserId &&
            input.actorUserId
          ) {
            const enriched = await transactionRepository.enrichCompletedCycle({
              cycleId: duplicate.id,
              actorUserId: input.actorUserId,
            });
            if (enriched) {
              await transactionRepository.saveCurrentSnapshot(snapshotForCycle(enriched));
              return { action: "ENRICHED" as const, cycle: enriched };
            }
          }
          return { action: "IGNORED" as const, cycle: duplicate };
        }
        const current = await transactionRepository.findCurrentCycle(input.conversationId);
        if (
          !current ||
          current.state !== "PENDING" ||
          input.repliedAt.getTime() < current.customerMessageAt.getTime()
        ) {
          return { action: "IGNORED" as const, cycle: current };
        }
        const completed = await transactionRepository.completePendingCycle({
          cycleId: current.id,
          adminReplyMessageLinkId: input.adminReplyMessageLinkId,
          actorUserId: input.actorUserId,
          repliedAt: input.repliedAt,
          responseDurationMs: elapsedResponseMs(current.responseStartedAt, input.repliedAt),
        });
        if (!completed) return { action: "IGNORED" as const, cycle: current };
        await transactionRepository.saveCurrentSnapshot(snapshotForCycle(completed));
        return { action: "COMPLETED" as const, cycle: completed };
      });
    },
    listForSummary: repository.listForSummary,
    listOverdue: repository.listOverdue,
    rebuild: repository.rebuild,
  };
}

export async function replayResponseCycleEvents(
  service: ResponseMetricService,
  events: ResponseRebuildEvent[],
) {
  let created = 0;
  let reset = 0;
  let completed = 0;
  let skipped = 0;
  for (const event of events) {
    const result =
      event.direction === "INBOUND"
        ? await service.recordCustomerMessage({
            tenantId: event.tenantId,
            storeId: event.storeId,
            mailboxId: event.mailboxId,
            conversationId: event.conversationId,
            customerMessageLinkId: event.sourceId,
            messageAt: event.messageAt,
          })
        : await service.recordAdminReply({
            conversationId: event.conversationId,
            adminReplyMessageLinkId: event.sourceId,
            actorUserId: null,
            repliedAt: event.messageAt,
          });
    if (result.action === "CREATED") created += 1;
    else if (result.action === "RESET") reset += 1;
    else if (result.action === "COMPLETED") completed += 1;
    else skipped += 1;
  }
  return { created, reset, completed, skipped };
}

function createInMemoryResponseCycleRepository(
  initialCycles: ResponseCycleShape[] = [],
): ResponseCycleRepository {
  const cycles = initialCycles.map((cycle) => ({ ...cycle }));
  const snapshots = new Map<string, CurrentResponseSnapshot>();
  let sequence = cycles.length;
  const currentCycle = (conversationId: string) =>
    cycles
      .filter((cycle) => cycle.conversationId === conversationId)
      .sort(
        (left, right) =>
          right.customerMessageAt.getTime() - left.customerMessageAt.getTime() ||
          right.id.localeCompare(left.id),
      )[0] ?? null;

  return {
    async findCurrentCycle(conversationId) {
      return currentCycle(conversationId);
    },
    async findCycleByCustomerMessageLinkId(customerMessageLinkId) {
      return cycles.find((cycle) => cycle.customerMessageLinkId === customerMessageLinkId) ?? null;
    },
    async findCycleByAdminReplyMessageLinkId(adminReplyMessageLinkId) {
      return (
        cycles.find((cycle) => cycle.adminReplyMessageLinkId === adminReplyMessageLinkId) ?? null
      );
    },
    async createPendingCycle(input) {
      const cycle: ResponseCycleShape = {
        id: `rebuild-cycle-${++sequence}`,
        tenantId: input.tenantId,
        storeId: input.storeId,
        mailboxId: input.mailboxId,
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
      if (!cycle || cycle.state !== "PENDING") return null;
      Object.assign(cycle, {
        state: "COMPLETED" as const,
        adminReplyMessageLinkId: input.adminReplyMessageLinkId ?? null,
        adminReplyAt: input.repliedAt,
        adminReplyActorUserId: input.actorUserId,
        responseDurationMs: input.responseDurationMs,
      });
      return cycle;
    },
    async enrichCompletedCycle(input) {
      const cycle = cycles.find((candidate) => candidate.id === input.cycleId);
      if (!cycle || cycle.state !== "COMPLETED") return null;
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
}

interface RebuildMailboxResponseMetricsInput {
  tenantId?: string;
  mailboxId?: string;
  limit?: number;
  cursorId?: string;
  batchSize?: number;
  minArticles?: number;
  onlyMissingDuration?: boolean;
  repliedOnly?: boolean;
  progressEvery?: number;
  dryRun: boolean;
}

export async function rebuildMailboxResponseMetricsBatch(input: {
  tenantId?: string;
  mailboxId?: string;
  cursorId?: string;
  batchSize?: number;
  minArticles?: number;
  onlyMissingDuration?: boolean;
  repliedOnly?: boolean;
  dryRun: boolean;
}) {
  const batchSize = input.batchSize ?? 200;
  const conversations = await prisma.mailboxConversation.findMany({
    where: {
      status: "active",
      ...(input.mailboxId ? { mailboxId: input.mailboxId } : {}),
      ...(input.tenantId ? { mailbox: { tenantId: input.tenantId } } : {}),
      ...(input.cursorId ? { id: { gt: input.cursorId } } : {}),
      ...(input.minArticles ? { articleCount: { gte: input.minArticles } } : {}),
      ...(input.onlyMissingDuration
        ? { OR: [{ responseMetric: null }, { responseMetric: { responseDurationMs: null } }] }
        : {}),
    },
    select: {
      id: true,
      mailboxId: true,
      articleCount: true,
      mailbox: { select: { tenantId: true, storeId: true } },
      messages: {
        where: { direction: { in: ["INBOUND", "OUTBOUND"] } },
        select: { id: true, direction: true, gmailInternalDate: true, createdAt: true },
        orderBy: [{ gmailInternalDate: "asc" }, { createdAt: "asc" }, { id: "asc" }],
      },
      responseCycles: {
        select: {
          id: true,
          tenantId: true,
          storeId: true,
          mailboxId: true,
          conversationId: true,
          state: true,
          customerMessageLinkId: true,
          customerMessageAt: true,
          responseStartedAt: true,
          adminReplyMessageLinkId: true,
          adminReplyAt: true,
          adminReplyActorUserId: true,
          responseDurationMs: true,
        },
        orderBy: [{ customerMessageAt: "asc" }, { createdAt: "asc" }, { id: "asc" }],
      },
    },
    orderBy: { id: "asc" },
    take: batchSize,
  });

  let written = 0;
  let skipped = 0;
  let replied = 0;
  let created = 0;
  let completed = 0;
  let pending = 0;
  let failures = 0;
  for (const conversation of conversations) {
    const events = conversation.messages
      .map((message) => ({
        tenantId: conversation.mailbox.tenantId,
        storeId: conversation.mailbox.storeId,
        mailboxId: conversation.mailboxId,
        conversationId: conversation.id,
        sourceId: message.id,
        direction: message.direction,
        messageAt: message.gmailInternalDate ?? message.createdAt,
      }))
      .sort(
        (left, right) =>
          left.messageAt.getTime() - right.messageAt.getTime() ||
          (left.direction === right.direction ? 0 : left.direction === "INBOUND" ? -1 : 1) ||
          left.sourceId.localeCompare(right.sourceId),
      );
    if (
      events.length === 0 ||
      (input.repliedOnly && !events.some((event) => event.direction === "OUTBOUND"))
    ) {
      skipped += 1;
      continue;
    }
    const replay = async (service: ResponseMetricService, repository: ResponseCycleRepository) => {
      const result = await replayResponseCycleEvents(service, events);
      const current = await repository.findCurrentCycle(conversation.id);
      return { ...result, current };
    };
    try {
      const result = input.dryRun
        ? await (() => {
            const repository = createInMemoryResponseCycleRepository(
              conversation.responseCycles.map((cycle) => ({ ...cycle })),
            );
            return replay(createResponseMetricService(repository), repository);
          })()
        : await prisma.$transaction(async (transaction) => {
            const repository = createPrismaResponseCycleRepository(transaction);
            return replay(createResponseMetricService(repository), repository);
          });
      created += result.created;
      completed += result.completed;
      skipped += result.skipped;
      if (result.current?.state === "PENDING") pending += 1;
      if (result.completed > 0) replied += 1;
      if (result.created > 0 || result.reset > 0 || result.completed > 0) written += 1;
    } catch (error) {
      failures += 1;
      console.error(
        `[MailboxResponseMetrics] rebuild_failed conversationId=${conversation.id}`,
        error,
      );
    }
  }
  return {
    examined: conversations.length,
    written,
    skipped,
    replied,
    created,
    completed,
    pending,
    failures,
    nextCursorId: conversations.length === batchSize ? (conversations.at(-1)?.id ?? null) : null,
    done: conversations.length < batchSize,
  };
}

async function rebuildMailboxResponseMetrics(input: RebuildMailboxResponseMetricsInput) {
  const batchSize = input.batchSize ?? input.limit ?? 200;
  let cursorId = input.cursorId;
  let examined = 0;
  let written = 0;
  let skipped = 0;
  let replied = 0;
  let created = 0;
  let completed = 0;
  let pending = 0;
  let failures = 0;
  do {
    const remaining = input.limit ? input.limit - examined : undefined;
    const result = await rebuildMailboxResponseMetricsBatch({
      ...input,
      cursorId,
      batchSize: remaining ? Math.min(batchSize, remaining) : batchSize,
    });
    examined += result.examined;
    written += result.written;
    skipped += result.skipped;
    replied += result.replied;
    created += result.created ?? 0;
    completed += result.completed ?? 0;
    pending += result.pending ?? 0;
    failures += result.failures ?? 0;
    cursorId = result.nextCursorId ?? undefined;
    if (input.progressEvery && examined % input.progressEvery === 0) {
      console.log(
        `[MailboxResponseMetrics] progress examined=${examined} created=${created} completed=${completed} pending=${pending} skipped=${skipped} failures=${failures}`,
      );
    }
    if (input.limit && examined >= input.limit) break;
  } while (cursorId);
  return {
    examined,
    written,
    skipped,
    replied,
    created,
    completed,
    pending,
    failures,
    nextCursorId: cursorId ?? null,
    done: !cursorId,
  };
}

function toCycleShape(row: {
  id: string;
  tenantId: string;
  storeId: string;
  mailboxId: string;
  conversationId: string;
  state: "PENDING" | "COMPLETED";
  customerMessageLinkId: string | null;
  customerMessageAt: Date;
  responseStartedAt: Date;
  adminReplyMessageLinkId: string | null;
  adminReplyAt: Date | null;
  adminReplyActorUserId: string | null;
  responseDurationMs: bigint | null;
}): ResponseCycleShape {
  return row;
}

function toMetricShape(row: {
  id: string;
  conversationId: string;
  state: "PENDING" | "COMPLETED";
  customerMessageAt: Date;
  responseStartedAt: Date;
  adminReplyAt: Date | null;
  adminReplyActorUserId: string | null;
  responseDurationMs: bigint | null;
  conversation?: {
    rtTicketId: number | null;
    subject: string | null;
    senderName: string | null;
    senderEmail: string | null;
    responseMetric?: { currentCycleId: string | null } | null;
  } | null;
}): ResponseMetricShape {
  return {
    conversationId: row.conversationId,
    customerMessageAt: row.customerMessageAt,
    responseStartedAt: row.responseStartedAt,
    latestAdminReplyAt: row.adminReplyAt,
    latestAdminReplyActorUserId: row.adminReplyActorUserId,
    responseDurationMs: row.responseDurationMs,
    state: row.state,
    currentCycleId: row.id,
    startDeferred: row.responseStartedAt.getTime() > row.customerMessageAt.getTime(),
    isCurrent: row.conversation?.responseMetric
      ? row.conversation.responseMetric.currentCycleId === row.id
      : undefined,
    conversation: row.conversation ?? null,
  };
}

type ResponsePrismaClient = typeof prisma | Prisma.TransactionClient;

export function createPrismaResponseCycleRepository(
  dbClient: ResponsePrismaClient,
): ResponseCycleRepository {
  const repository: ResponseCycleRepository = {
    async findCurrentCycle(conversationId) {
      const row = await dbClient.mailboxResponseCycle.findFirst({
        where: { conversationId },
        orderBy: [{ customerMessageAt: "desc" }, { createdAt: "desc" }],
      });
      return row ? toCycleShape(row) : null;
    },
    async findCycleByCustomerMessageLinkId(customerMessageLinkId) {
      const row = await dbClient.mailboxResponseCycle.findUnique({
        where: { customerMessageLinkId },
      });
      return row ? toCycleShape(row) : null;
    },
    async findCycleByAdminReplyMessageLinkId(adminReplyMessageLinkId) {
      const row = await dbClient.mailboxResponseCycle.findUnique({
        where: { adminReplyMessageLinkId },
      });
      return row ? toCycleShape(row) : null;
    },
    async createPendingCycle(input) {
      const row = await dbClient.mailboxResponseCycle.create({
        data: {
          tenantId: input.tenantId,
          storeId: input.storeId,
          mailboxId: input.mailboxId,
          conversationId: input.conversationId,
          state: "PENDING",
          customerMessageLinkId: input.customerMessageLinkId ?? null,
          customerMessageAt: input.customerMessageAt,
          responseStartedAt: input.responseStartedAt,
        },
      });
      return toCycleShape(row);
    },
    async resetPendingCycle(input) {
      await dbClient.mailboxResponseCycle.updateMany({
        where: {
          id: input.cycleId,
          state: "PENDING",
          customerMessageAt: { lt: input.customerMessageAt },
        },
        data: {
          customerMessageLinkId: input.customerMessageLinkId ?? null,
          customerMessageAt: input.customerMessageAt,
          responseStartedAt: input.responseStartedAt,
        },
      });
      const row = await dbClient.mailboxResponseCycle.findUnique({ where: { id: input.cycleId } });
      if (!row) throw new Error("response_cycle_missing");
      return toCycleShape(row);
    },
    async completePendingCycle(input) {
      await dbClient.mailboxResponseCycle.updateMany({
        where: { id: input.cycleId, state: "PENDING", adminReplyMessageLinkId: null },
        data: {
          state: "COMPLETED",
          adminReplyMessageLinkId: input.adminReplyMessageLinkId ?? null,
          adminReplyAt: input.repliedAt,
          adminReplyActorUserId: input.actorUserId,
          responseDurationMs: input.responseDurationMs,
        },
      });
      const row = await dbClient.mailboxResponseCycle.findUnique({ where: { id: input.cycleId } });
      return row ? toCycleShape(row) : null;
    },
    async enrichCompletedCycle(input) {
      await dbClient.mailboxResponseCycle.updateMany({
        where: { id: input.cycleId, state: "COMPLETED", adminReplyActorUserId: null },
        data: { adminReplyActorUserId: input.actorUserId },
      });
      const row = await dbClient.mailboxResponseCycle.findUnique({ where: { id: input.cycleId } });
      return row ? toCycleShape(row) : null;
    },
    async saveCurrentSnapshot(snapshot) {
      await dbClient.mailboxResponseMetric.upsert({
        where: { conversationId: snapshot.conversationId },
        create: {
          conversationId: snapshot.conversationId,
          mailboxId: snapshot.mailboxId,
          tenantId: snapshot.tenantId,
          storeId: snapshot.storeId,
          currentCycleId: snapshot.currentCycleId,
          responseStartedAt: snapshot.responseStartedAt,
          latestAdminReplyAt: snapshot.latestAdminReplyAt,
          latestAdminReplyActorUserId: snapshot.latestAdminReplyActorUserId ?? null,
          responseDurationMs: snapshot.responseDurationMs,
        },
        update: {
          currentCycleId: snapshot.currentCycleId,
          responseStartedAt: snapshot.responseStartedAt,
          latestAdminReplyAt: snapshot.latestAdminReplyAt,
          latestAdminReplyActorUserId: snapshot.latestAdminReplyActorUserId ?? null,
          responseDurationMs: snapshot.responseDurationMs,
        },
      });
    },
    async listForSummary(input) {
      const rows = await dbClient.mailboxResponseCycle.findMany({
        where: {
          tenantId: input.tenantId,
          ...(input.storeId ? { storeId: input.storeId } : {}),
          ...(input.mailboxId ? { mailboxId: input.mailboxId } : {}),
          ...(input.from && input.to
            ? { customerMessageAt: { gte: input.from, lt: input.to } }
            : {}),
        },
        include: {
          conversation: {
            select: {
              rtTicketId: true,
              subject: true,
              senderName: true,
              senderEmail: true,
              responseMetric: { select: { currentCycleId: true } },
            },
          },
        },
        orderBy: [{ customerMessageAt: "asc" }, { createdAt: "asc" }],
      });
      return rows.map(toMetricShape);
    },
    async listOverdue(input) {
      const cutoff = new Date(input.now.getTime() - input.thresholdMs);
      const rows = await dbClient.mailboxResponseCycle.findMany({
        where: {
          tenantId: input.tenantId,
          ...(input.storeId ? { storeId: input.storeId } : {}),
          ...(input.mailboxId ? { mailboxId: input.mailboxId } : {}),
          OR: [
            { state: "PENDING", responseStartedAt: { lt: cutoff } },
            { state: "COMPLETED", responseDurationMs: { gt: BigInt(input.thresholdMs) } },
          ],
          conversation: {
            status: "active",
            labels: { some: { label: { type: "INBOX", state: "ACTIVE" } } },
          },
        },
        include: {
          conversation: {
            select: {
              rtTicketId: true,
              subject: true,
              senderName: true,
              senderEmail: true,
              responseMetric: { select: { currentCycleId: true } },
            },
          },
        },
        orderBy: [{ responseStartedAt: "asc" }, { customerMessageAt: "asc" }],
      });
      return rows
        .map(toMetricShape)
        .filter((row) => row.latestAdminReplyAt !== null || row.isCurrent !== false);
    },
    rebuild: rebuildMailboxResponseMetrics,
  };
  if (dbClient === prisma) {
    repository.withTransaction = <T>(
      work: (transactionRepository: ResponseCycleRepository) => Promise<T>,
    ) => prisma.$transaction((tx) => work(createPrismaResponseCycleRepository(tx)));
  }
  return repository;
}

export const mailboxResponseMetrics = createResponseMetricService(
  createPrismaResponseCycleRepository(prisma),
);
