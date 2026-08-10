import { Prisma } from "@prisma/client";

import {
  getDashboardShopifyProductSales,
  type ShopifyProductSalesResponse,
} from "@/lib/analytics/shopify-product-sales";

import type { SalesTargetPeriod } from "./sales-target-period";
import {
  prismaSalesTargetRepository,
  type SalesTargetOwner,
  type SalesTargetRecord,
} from "./sales-target-repository";

export type SalesTargetCurrentIssue = {
  code: "currency_conflict" | "unavailable";
  message: string;
  currencies?: string[];
};

export type SalesTargetProgressResponse = {
  scope: {
    type: "WORKSPACE" | "STORE";
    shopId: string | null;
    storeId: string | null;
    label: string;
  };
  period: {
    type: SalesTargetPeriod["type"];
    key: string;
    label: string;
    start: string;
    end: string;
    status: SalesTargetPeriod["status"];
    daysLeft: number | null;
  };
  current: {
    amount: string | null;
    currencyCode: string | null;
    partial: boolean;
    loadedStores: number;
    totalStores: number;
    stores: ShopifyProductSalesResponse["stores"];
    issue?: SalesTargetCurrentIssue;
  };
  target: {
    id: string;
    amount: string;
    currencyCode: string;
  } | null;
  progress: {
    percentage: number;
    visualPercentage: number;
  } | null;
};

export type SalesTargetProgressInput = {
  tenantId: string;
  shopId: string | null;
  owner: SalesTargetOwner;
  period: SalesTargetPeriod;
};

export type SalesTargetProgressDependencies = {
  loadShopifySales(input: {
    tenantId: string;
    from: string;
    to: string;
    shopId: string | null;
  }): Promise<ShopifyProductSalesResponse>;
  getSalesTarget(input: {
    tenantId: string;
    owner: SalesTargetOwner;
    periodType: SalesTargetPeriod["type"];
    periodStart: Date;
  }): Promise<SalesTargetRecord | null>;
};

const defaultDependencies: SalesTargetProgressDependencies = {
  loadShopifySales: getDashboardShopifyProductSales,
  getSalesTarget: ({ tenantId, owner, periodType, periodStart }) =>
    prismaSalesTargetRepository.getSalesTarget({
      tenantId,
      owner,
      periodType,
      periodStart,
    }),
};

export async function getSalesTargetProgress(
  input: SalesTargetProgressInput,
  dependencies: Partial<SalesTargetProgressDependencies> = {},
): Promise<SalesTargetProgressResponse> {
  const resolvedDependencies = { ...defaultDependencies, ...dependencies };
  const target = await resolvedDependencies.getSalesTarget({
    tenantId: input.tenantId,
    owner: input.owner,
    periodType: input.period.type,
    periodStart: toUtcDate(input.period.start),
  });

  let report: ShopifyProductSalesResponse | null = null;
  if (input.period.status !== "upcoming") {
    const effectiveTo = input.period.effectiveTo;
    if (!effectiveTo) throw new Error("Sales target period is missing an effective end date");
    report = await resolvedDependencies.loadShopifySales({
      tenantId: input.tenantId,
      from: input.period.start,
      to: effectiveTo,
      shopId: input.shopId,
    });
  }

  const current = buildCurrent(report, input.owner, target);
  const progress = buildProgress(current.amount, target);

  return {
    scope: {
      type: input.owner.scope,
      shopId: input.owner.shopId,
      storeId: input.owner.storeId,
      label: input.owner.label,
    },
    period: {
      type: input.period.type,
      key: input.period.key,
      label: input.period.label,
      start: input.period.start,
      end: input.period.end,
      status: input.period.status,
      daysLeft: input.period.daysLeft,
    },
    current,
    target: target
      ? {
          id: target.id,
          amount: target.targetAmount.toString(),
          currencyCode: target.currencyCode,
        }
      : null,
    progress,
  };
}

function buildCurrent(
  report: ShopifyProductSalesResponse | null,
  owner: SalesTargetOwner,
  target: SalesTargetRecord | null,
): SalesTargetProgressResponse["current"] {
  if (!report) {
    return {
      amount: "0",
      currencyCode: target?.currencyCode ?? owner.currencyCode,
      partial: false,
      loadedStores: 0,
      totalStores: 0,
      stores: [],
    };
  }

  const currencies = Object.keys(report.summary.totalSalesByCurrency).sort();
  const loadedStores = report.stores.filter((store) => store.status === "ok").length;
  const issue = buildIssue(report, currencies, target);
  const amount = issue
    ? null
    : currencies.length === 1
      ? report.summary.totalSalesByCurrency[currencies[0]]
      : null;

  return {
    amount,
    currencyCode: amount === null ? null : currencies[0],
    partial: report.partial,
    loadedStores,
    totalStores: report.stores.length,
    stores: report.stores,
    ...(issue ? { issue } : {}),
  };
}

function buildIssue(
  report: ShopifyProductSalesResponse,
  currencies: string[],
  target: SalesTargetRecord | null,
): SalesTargetCurrentIssue | undefined {
  if (currencies.length > 1) {
    return {
      code: "currency_conflict",
      currencies,
      message: "Workspace sales targets require one reporting currency",
    };
  }
  if (currencies.length === 1 && target && target.currencyCode !== currencies[0]) {
    return {
      code: "currency_conflict",
      currencies: [target.currencyCode, currencies[0]].sort(),
      message: "The saved target currency does not match Shopify reporting currency",
    };
  }
  if (!currencies.length && report.stores.length > 0) {
    return {
      code: "unavailable",
      message: "Shopify Total Sales is unavailable for the selected stores",
    };
  }
  return undefined;
}

function buildProgress(
  currentAmount: string | null,
  target: SalesTargetRecord | null,
): SalesTargetProgressResponse["progress"] {
  if (currentAmount === null || !target) return null;
  const percentage = new Prisma.Decimal(currentAmount)
    .div(target.targetAmount)
    .mul(100)
    .toDecimalPlaces(2)
    .toNumber();
  return {
    percentage,
    visualPercentage: Math.min(100, Math.max(0, percentage)),
  };
}

function toUtcDate(value: string): Date {
  return new Date(`${value}T00:00:00.000Z`);
}
