export type CatalogEventType =
  | "cache.fresh_hit"
  | "cache.stale_hit"
  | "cache.miss"
  | "cache.emergency_stale"
  | "refresh.success"
  | "refresh.failure"
  | "refresh.failover"
  | "budget.denied"
  | "provider.rate_limited"
  | "commercial.refresh";

export interface CatalogEventInput {
  type: CatalogEventType;
  blueprintId: number;
  printProviderId: number;
  accountId?: string | null;
  printifyShopId?: string | null;
  freshness?: string;
  ageMs?: number;
  retryAfterMs?: number | null;
  reason?: string;
}

export interface CatalogEvent extends CatalogEventInput {
  occurredAt: string;
  scope: "printify.catalog";
}

export function buildCatalogEvent(input: CatalogEventInput, now = new Date()): CatalogEvent {
  return {
    scope: "printify.catalog",
    occurredAt: now.toISOString(),
    ...input,
  };
}

export function recordCatalogEvent(input: CatalogEventInput): CatalogEvent {
  const event = buildCatalogEvent(input);
  const serialized = JSON.stringify(event);
  if (input.type.endsWith("failure") || input.type === "provider.rate_limited") {
    console.warn(serialized);
  } else {
    console.info(serialized);
  }
  return event;
}
