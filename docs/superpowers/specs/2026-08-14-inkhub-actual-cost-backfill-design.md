# InkHub Actual Cost Historical Backfill Design

**Date:** 2026-08-14
**Status:** Approved for implementation

## Goal

Provide an explicit, operator-controlled way to refresh historical InkHub/Auto Fulfill costs into `Order.actualTotalCost` without coupling the operation to Triple Whale `Sync All`.

## Architecture

The operator runs a standalone TypeScript CLI. The CLI resolves one store or every active tenant store mapped to InkHub, validates an explicit date range, and either prints the plan or enqueues one deterministic BullMQ `backfill-inkhub-orders` job per mapped store.

The existing `inkhub-order-sync` worker handles the job with `kind: "backfill"`, calls `syncInkhubStore`, fetches all provider pages in the requested range, normalizes provider costs, and upserts orders using the existing tenant/shop/order uniqueness key. Triple Whale queues and the dashboard `Sync All` endpoint are not involved.

## CLI Contract

```text
pnpm run inkhub:backfill-costs -- \
  --tenant-id TENANT_ID \
  --from ISO_DATE_OR_DATETIME \
  --to ISO_DATE_OR_DATETIME \
  [--store-id STORE_ID] \
  (--dry-run | --enqueue)
```

- `--tenant-id` is required.
- `--from` and `--to` are required and inclusive at the provider boundary.
- Date-only values are interpreted as UTC start/end of day.
- Full ISO datetimes with an offset are recommended for tenant-local dates.
- `--store-id` limits the run to one active, InkHub-mapped store; without it, all mapped stores in the tenant are selected.
- Exactly one of `--dry-run` or `--enqueue` is required.

## Safety

- `--dry-run` performs only the tenant-scoped store lookup and prints targets; it does not enqueue or write orders.
- `--enqueue` creates one deterministic job per target, so an active duplicate range is not created by repeating the same command.
- The CLI never calls the Triple Whale `Sync All` endpoint and never changes Triple Whale daily stats.
- The worker remains the only process that calls InkHub and writes orders; the CLI does not bypass retries or provider normalization.
- The operator must ensure the existing standalone worker is healthy before enqueueing.

## Failure and Recovery

BullMQ retries failed jobs using the existing InkHub queue policy. The worker logs the store and error. A later run of the same explicit range is safe because order upserts use the existing stable InkHub identity and do not create duplicate orders.

## Out of Scope

- Adding backfill behavior to Triple Whale `Sync All`.
- Adding a dashboard button for historical InkHub sync.
- Adding a schema or migration.
- Running the backfill against production as part of deployment.
