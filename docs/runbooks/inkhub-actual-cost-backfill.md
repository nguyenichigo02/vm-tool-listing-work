# InkHub Actual Cost Backfill Runbook

This is a separate historical InkHub job. It is not part of Triple Whale `Sync All` and must not be added to that button.

## Preconditions

- Run from the deployed app directory with the production `.env` available.
- Confirm the existing standalone worker is healthy. Do not start a second worker if PM2/systemd already manages `pnpm worker`.
- Confirm InkHub credentials are configured for the tenant.
- Use an explicit ISO datetime offset when the range should follow Vietnam local days.

## 1. Inspect mapped stores

Use a read-only query or the Stores UI to get the tenant ID, store ID, and InkHub mapping:

```sql
SELECT id, name, inkhub_shop_id
FROM stores
WHERE tenant_id = '<TENANT_ID>'
  AND deleted_at IS NULL
ORDER BY created_at;
```

Only rows with a non-null `inkhub_shop_id` are eligible.

## 2. Dry-run first

For Vietnam-local dates, pass the `+07:00` offset explicitly:

```bash
pnpm run inkhub:backfill-costs -- \
  --tenant-id '<TENANT_ID>' \
  --from '2026-08-01T00:00:00+07:00' \
  --to '2026-08-13T23:59:59.999+07:00' \
  --dry-run
```

The `\` must be the final character on each continued line. If the shell or terminal adds spaces after it, use one line instead:

```bash
pnpm run inkhub:backfill-costs -- --tenant-id '<TENANT_ID>' --from '2026-08-01T00:00:00+07:00' --to '2026-08-13T23:59:59.999+07:00' --dry-run
```

The command only reads mapped stores and prints the exact target ranges. It does not enqueue jobs and does not update orders.

To preview one store only, add:

```bash
--store-id '<STORE_ID>'
```

## 3. Enqueue the backfill

After reviewing the dry-run output, rerun the same command with `--enqueue` instead of `--dry-run`:

```bash
pnpm run inkhub:backfill-costs -- \
  --tenant-id '<TENANT_ID>' \
  --from '2026-08-01T00:00:00+07:00' \
  --to '2026-08-13T23:59:59.999+07:00' \
  --enqueue
```

The CLI enqueues one `backfill-inkhub-orders` job per mapped store and prints each job ID. It does not call Triple Whale and does not enqueue `Sync All`.

## 4. Worker behavior

The existing `inkhub-order-sync` worker consumes the jobs with `kind: "backfill"`:

1. Fetch every InkHub order page in the requested range.
2. Normalize fulfillment, shipping, tax, other, and total provider costs.
3. Upsert the order and its line items.
4. Store `actualTotalCost` and `actualCostStatus = READY` when a total is available.

The worker runs with concurrency `1` and the existing retry policy. Re-running a range is safe because the order upsert uses the existing tenant/shop/order identity instead of creating a new order.

## 5. Verify after completion

Check the worker logs for `[InkhubOrderSync]` completion/failure and then reload the dashboard. The Actual Cost card reads PostgreSQL; no separate dashboard sync is required.

For a read-only database check:

```sql
SELECT
  COUNT(*) AS orders,
  COUNT(*) FILTER (WHERE actual_cost_status = 'READY' AND actual_total_cost IS NOT NULL) AS ready_costs,
  COUNT(*) FILTER (WHERE actual_cost_status IS DISTINCT FROM 'READY' OR actual_total_cost IS NULL) AS pending_costs,
  SUM(actual_total_cost) FILTER (WHERE actual_cost_status = 'READY' AND actual_total_cost IS NOT NULL) AS actual_cost
FROM orders
WHERE tenant_id = '<TENANT_ID>'
  AND store_id = '<STORE_ID>'
  AND created_at >= '<UTC_FROM>'
  AND created_at < '<UTC_TO_EXCLUSIVE>';
```

Do not run the same range concurrently from multiple terminals. The deterministic job ID prevents duplicate active ranges, but a single operator run is easier to audit.
