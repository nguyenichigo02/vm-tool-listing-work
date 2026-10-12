import { formatInTimeZone } from "date-fns-tz";
import { decrypt } from "@/lib/crypto/envelope";
import { prisma } from "@/lib/db";
import { fetchSummaryData } from "./client";
import { calendarDateToUtcMidnight, shiftCalendarDate } from "./date-ranges";
import { TripleWhaleRequestGate } from "./request-gate";
import { DEFAULT_TRIPLE_WHALE_TIMEZONE, TRIPLE_WHALE_FULL_DAY_HOUR } from "./timezone";
import type { TWDailyRecord } from "./types";

async function upsertDailyRecords(credentialId: string, records: TWDailyRecord[]): Promise<void> {
  for (const record of records) {
    if (!record.date) continue;
    const date = calendarDateToUtcMidnight(record.date);

    await prisma.tripleWhaleDailyStat.upsert({
      where: { credentialId_date: { credentialId, date } },
      create: {
        credentialId,
        date,
        orderRevenue: record.orderRevenue,
        netProfit: record.netProfit,
        netMargin: record.netMargin,
        orders: record.orders,
        paymentGateways: record.paymentGateways,
        shipping: record.shipping,
        blendedAdSpend: record.blendedAdSpend,
        cogs: record.cogs,
        totalCost: record.totalCost,
      },
      update: {
        orderRevenue: record.orderRevenue,
        netProfit: record.netProfit,
        netMargin: record.netMargin,
        orders: record.orders,
        paymentGateways: record.paymentGateways,
        shipping: record.shipping,
        blendedAdSpend: record.blendedAdSpend,
        cogs: record.cogs,
        totalCost: record.totalCost,
        syncedAt: new Date(),
      },
    });
  }
}

export async function syncStoreRange(input: {
  credentialId: string;
  from: string;
  to: string;
}): Promise<void> {
  const credential = await prisma.tripleWhaleCredential.findUnique({
    where: { id: input.credentialId },
    include: { tenant: true },
  });
  if (!credential) throw new Error(`No Triple Whale credential for ID ${input.credentialId}`);

  const timezone = credential.tenant.twTimezone ?? DEFAULT_TRIPLE_WHALE_TIMEZONE;
  const today = formatInTimeZone(new Date(), timezone, "yyyy-MM-dd");
  const yesterday = shiftCalendarDate(today, -1);
  const dayBeforeYesterday = shiftCalendarDate(today, -2);
  const requests: Array<{
    startDate: string;
    endDate: string;
  }> = [];

  // Provider periods are reporting calendar dates. Keep trailing days separate
  // so their hourly charts are aggregated correctly, but never shift their dates.
  if (input.from <= dayBeforeYesterday) {
    requests.push({
      startDate: input.from,
      endDate: input.to < dayBeforeYesterday ? input.to : dayBeforeYesterday,
    });
  }
  if (input.from <= yesterday && input.to >= yesterday) {
    requests.push({ startDate: yesterday, endDate: yesterday });
  }
  if (input.from <= today && input.to >= today) {
    requests.push({ startDate: today, endDate: today });
  }

  const requestGate = new TripleWhaleRequestGate();
  try {
    for (const request of requests) {
      const records = await fetchSummaryData({
        apiKey: decrypt(credential.apiKeyEncrypted),
        shopDomain: credential.shopDomain,
        startDate: request.startDate,
        endDate: request.endDate,
        todayHour: TRIPLE_WHALE_FULL_DAY_HOUR,
        requestGate,
      });
      await upsertDailyRecords(input.credentialId, records);
    }
  } finally {
    requestGate.close();
  }
}

export async function syncStore(credentialId: string): Promise<void> {
  const credential = await prisma.tripleWhaleCredential.findUnique({
    where: { id: credentialId },
    include: { tenant: true },
  });
  if (!credential) throw new Error(`No Triple Whale credential for ID ${credentialId}`);

  const timezone = credential.tenant.twTimezone ?? DEFAULT_TRIPLE_WHALE_TIMEZONE;
  const now = new Date();
  const today = formatInTimeZone(now, timezone, "yyyy-MM-dd");
  const yesterday = shiftCalendarDate(today, -1);
  const cursorDate = credential.lastSyncedAt
    ? formatInTimeZone(credential.lastSyncedAt, timezone, "yyyy-MM-dd")
    : formatInTimeZone(credential.syncFromDate, timezone, "yyyy-MM-dd");

  if (cursorDate > today) return;

  const startDate = cursorDate > yesterday ? yesterday : cursorDate;

  await syncStoreRange({ credentialId, from: startDate, to: today });

  await prisma.tripleWhaleCredential.update({
    where: { id: credentialId },
    data: { lastSyncedAt: new Date(), syncError: null },
  });
}

export async function syncAllStoresForTenant(tenantId: string): Promise<void> {
  const credentials = await prisma.tripleWhaleCredential.findMany({
    where: { tenantId },
    select: { id: true },
  });
  await Promise.allSettled(credentials.map((credential) => syncStore(credential.id)));
}

export async function handleSyncError(credentialId: string, error: unknown): Promise<void> {
  await prisma.tripleWhaleCredential.update({
    where: { id: credentialId },
    data: { syncError: error instanceof Error ? error.message : String(error) },
  });
}
