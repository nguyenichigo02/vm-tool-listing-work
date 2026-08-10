import { formatInTimeZone } from "date-fns-tz";
import { NextResponse } from "next/server";

import { parseSalesTargetAmount } from "@/lib/analytics/sales-target-amount";
import {
  normalizeSalesTargetPeriod,
  type SalesTargetPeriodType,
} from "@/lib/analytics/sales-target-period";
import { getSalesTargetProgress } from "@/lib/analytics/sales-target-progress";
import {
  assertSalesTargetOwnerCurrency,
  prismaSalesTargetRepository,
} from "@/lib/analytics/sales-target-repository";
import { requireFeature } from "@/lib/auth/guards";
import { prisma } from "@/lib/db";
import { DEFAULT_TRIPLE_WHALE_TIMEZONE } from "@/lib/triple-whale/timezone";

export type SalesTargetRequest = {
  periodType: SalesTargetPeriodType;
  period: string;
  shopId: string | null;
};

export type SaveSalesTargetRequest = SalesTargetRequest & {
  targetAmount: string;
};

const NO_STORE_HEADERS = { "Cache-Control": "private, no-store" };

export function parseSalesTargetRequest(params: URLSearchParams): SalesTargetRequest {
  const periodType = params.get("periodType");
  const period = params.get("period");
  if (!periodType || !period) throw new Error("periodType and period required");
  if (periodType !== "MONTH" && periodType !== "QUARTER") {
    throw new Error("Invalid period type");
  }
  normalizeSalesTargetPeriod({ periodType, period, today: "2000-01-01" });
  return { periodType, period, shopId: params.get("shopId") || null };
}

export function parseSaveSalesTargetBody(body: unknown): SaveSalesTargetRequest {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("Invalid sales target body");
  }
  const value = body as Record<string, unknown>;
  const periodType = value.periodType;
  const period = value.period;
  const targetAmount = value.targetAmount;
  if (
    (periodType !== "MONTH" && periodType !== "QUARTER") ||
    typeof period !== "string" ||
    typeof targetAmount !== "string"
  ) {
    throw new Error("Invalid sales target body");
  }
  normalizeSalesTargetPeriod({ periodType, period, today: "2000-01-01" });
  const shopId = value.shopId;
  if (shopId !== undefined && shopId !== null && typeof shopId !== "string") {
    throw new Error("Invalid sales target shop");
  }
  return {
    periodType,
    period,
    shopId: typeof shopId === "string" && shopId ? shopId : null,
    targetAmount,
  };
}

async function getTenantTimezone(tenantId: string): Promise<string> {
  const tenant = await prisma.tenant.findUnique({
    where: { id: tenantId },
    select: { twTimezone: true },
  });
  return tenant?.twTimezone ?? DEFAULT_TRIPLE_WHALE_TIMEZONE;
}

function utcDate(value: string): Date {
  return new Date(`${value}T00:00:00.000Z`);
}

function jsonResponse(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: NO_STORE_HEADERS });
}

export async function GET(request: Request) {
  const { session, response } = await requireFeature("stores");
  if (response) return response;

  try {
    const parsed = parseSalesTargetRequest(new URL(request.url).searchParams);
    const timezone = await getTenantTimezone(session.tenantId);
    const today = formatInTimeZone(new Date(), timezone, "yyyy-MM-dd");
    const period = normalizeSalesTargetPeriod({ ...parsed, today });
    const owner = await prismaSalesTargetRepository.resolveSalesTargetOwner({
      tenantId: session.tenantId,
      shopId: parsed.shopId,
    });
    const result = await getSalesTargetProgress({
      tenantId: session.tenantId,
      shopId: parsed.shopId,
      owner,
      period,
    });
    return jsonResponse(result);
  } catch (error) {
    return jsonResponse(
      { error: error instanceof Error ? error.message : "Invalid sales target request" },
      400,
    );
  }
}

export async function PUT(request: Request) {
  const { session, response } = await requireFeature("stores");
  if (response) return response;

  try {
    const parsed = parseSaveSalesTargetBody(await request.json());
    const timezone = await getTenantTimezone(session.tenantId);
    const today = formatInTimeZone(new Date(), timezone, "yyyy-MM-dd");
    const period = normalizeSalesTargetPeriod({ ...parsed, today });
    const owner = await prismaSalesTargetRepository.resolveSalesTargetOwner({
      tenantId: session.tenantId,
      shopId: parsed.shopId,
    });
    assertSalesTargetOwnerCurrency(owner);
    const targetAmount = parseSalesTargetAmount(parsed.targetAmount);
    await prismaSalesTargetRepository.upsertSalesTarget({
      tenantId: session.tenantId,
      owner,
      periodType: period.type,
      periodStart: utcDate(period.start),
      periodEnd: utcDate(period.end),
      currencyCode: owner.currencyCode,
      targetAmount,
      userId: session.id,
    });
    const result = await getSalesTargetProgress({
      tenantId: session.tenantId,
      shopId: parsed.shopId,
      owner,
      period,
    });
    return jsonResponse(result);
  } catch (error) {
    return jsonResponse(
      { error: error instanceof Error ? error.message : "Invalid sales target request" },
      400,
    );
  }
}
