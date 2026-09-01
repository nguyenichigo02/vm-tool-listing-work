import { NextResponse } from "next/server";
import type { CatalogUnavailableError } from "./catalog-types";

export function catalogRefreshPendingResponse(error: CatalogUnavailableError): NextResponse {
  const retryAt = error.retryAt ?? new Date(Date.now() + 30_000);
  const retryAfterSeconds = Math.max(1, Math.ceil((retryAt.getTime() - Date.now()) / 1000));

  return NextResponse.json(
    {
      error: error.message,
      code: "PRINTIFY_CATALOG_REFRESH_PENDING",
      retryAt: retryAt.toISOString(),
      retryable: true,
    },
    {
      status: 503,
      headers: { "Retry-After": String(retryAfterSeconds) },
    },
  );
}
