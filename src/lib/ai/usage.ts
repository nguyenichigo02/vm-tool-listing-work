import { Prisma } from "@prisma/client";

import { prisma } from "@/lib/db";

export interface AiUsageEventInput {
  tenantId: string;
  provider: string;
  model: string;
  draftId?: string | null;
  status: "success" | "failed";
  cacheHit?: boolean;
  tokensIn?: number;
  tokensOut?: number;
  errorCode?: string | null;
}

export interface AiUsageBucket {
  requests: number;
  generated: number;
  cacheHits: number;
  failed: number;
  tokensIn: number;
  tokensOut: number;
}

interface AiUsageAggregateRow {
  date: Date | string;
  provider: string;
  model: string;
  requests: number;
  generated: number;
  cacheHits: number;
  failed: number;
  tokensIn: number;
  tokensOut: number;
}

export async function recordAiUsageEvent(input: AiUsageEventInput): Promise<void> {
  try {
    await prisma.aiUsageEvent.create({
      data: {
        tenantId: input.tenantId,
        provider: input.provider,
        model: input.model,
        draftId: input.draftId ?? null,
        status: input.status,
        cacheHit: input.cacheHit ?? false,
        tokensIn: input.tokensIn ?? 0,
        tokensOut: input.tokensOut ?? 0,
        errorCode: input.errorCode ?? null,
      },
    });
  } catch (error) {
    console.error("[AI Usage] Failed to record usage event", error);
  }
}

export async function getAiUsageSummary(tenantId: string) {
  const now = new Date();
  const todayStart = startOfLocalDay(now);
  const sevenDaysStart = startOfLocalDay(new Date(now.getTime() - 6 * 24 * 60 * 60 * 1000));

  const rows = await prisma.$queryRaw<AiUsageAggregateRow[]>(Prisma.sql`
    SELECT
      DATE_TRUNC('day', created_at)::date AS "date",
      provider,
      model,
      COUNT(*)::int AS "requests",
      COUNT(*) FILTER (
        WHERE status <> 'failed' AND cache_hit = false
      )::int AS "generated",
      COUNT(*) FILTER (
        WHERE status <> 'failed' AND cache_hit = true
      )::int AS "cacheHits",
      COUNT(*) FILTER (WHERE status = 'failed')::int AS "failed",
      COALESCE(SUM(tokens_in), 0)::double precision AS "tokensIn",
      COALESCE(SUM(tokens_out), 0)::double precision AS "tokensOut"
    FROM ai_usage_events
    WHERE tenant_id = ${tenantId}
      AND created_at >= ${sevenDaysStart}
    GROUP BY 1, provider, model
    ORDER BY 1 ASC, provider ASC, model ASC
  `);

  const today = emptyBucket();
  const byProvider = new Map<string, AiUsageBucket>();
  const byModel = new Map<string, AiUsageBucket>();
  const sevenDays = new Map<string, AiUsageBucket>();

  for (let i = 0; i < 7; i++) {
    const date = new Date(sevenDaysStart.getTime() + i * 24 * 60 * 60 * 1000);
    sevenDays.set(formatDateKey(date), emptyBucket());
  }

  const todayKey = formatDateKey(todayStart);
  for (const row of rows) {
    const bucketKey = formatDateKey(row.date);
    const aggregate = {
      requests: Number(row.requests),
      generated: Number(row.generated),
      cacheHits: Number(row.cacheHits),
      failed: Number(row.failed),
      tokensIn: Number(row.tokensIn),
      tokensOut: Number(row.tokensOut),
    };

    const dailyBucket = sevenDays.get(bucketKey) ?? emptyBucket();
    mergeBucket(dailyBucket, aggregate);
    sevenDays.set(bucketKey, dailyBucket);

    if (bucketKey === todayKey) mergeBucket(today, aggregate);

    const providerBucket = byProvider.get(row.provider) ?? emptyBucket();
    mergeBucket(providerBucket, aggregate);
    byProvider.set(row.provider, providerBucket);

    const modelKey = `${row.provider}:${row.model}`;
    const modelBucket = byModel.get(modelKey) ?? emptyBucket();
    mergeBucket(modelBucket, aggregate);
    byModel.set(modelKey, modelBucket);
  }

  return {
    today,
    sevenDays: [...sevenDays.entries()].map(([date, bucket]) => ({ date, ...bucket })),
    byProvider: [...byProvider.entries()].map(([provider, bucket]) => ({ provider, ...bucket })),
    byModel: [...byModel.entries()].map(([key, bucket]) => {
      const [provider, ...modelParts] = key.split(":");
      return { provider, model: modelParts.join(":"), ...bucket };
    }),
  };
}

function emptyBucket(): AiUsageBucket {
  return {
    requests: 0,
    generated: 0,
    cacheHits: 0,
    failed: 0,
    tokensIn: 0,
    tokensOut: 0,
  };
}

function mergeBucket(bucket: AiUsageBucket, aggregate: AiUsageBucket): void {
  bucket.requests += aggregate.requests;
  bucket.generated += aggregate.generated;
  bucket.cacheHits += aggregate.cacheHits;
  bucket.failed += aggregate.failed;
  bucket.tokensIn += aggregate.tokensIn;
  bucket.tokensOut += aggregate.tokensOut;
}

function startOfLocalDay(date: Date): Date {
  const result = new Date(date);
  result.setHours(0, 0, 0, 0);
  return result;
}

function formatDateKey(date: Date | string): string {
  if (typeof date === "string") return date.slice(0, 10);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}
