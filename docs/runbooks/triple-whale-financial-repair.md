# Triple Whale Financial Repair Runbook

This standalone reconciliation refreshes Triple Whale Revenue, Orders, Ads, COGS, Shipping, Net Profit, and Expected Cost for every stored day. Expected Cost is persisted as `COGS + Shipping`. It does not sync or alter InkHub Actual Cost.

## Preconditions

- Deploy the parser correction before running this command.
- Run from the deployed app directory with the production `.env` available.
- Resolve the production tenant ID and tenant-local Today before starting.
- Run one operator command at a time. The command processes shops and 31-day ranges sequentially.

## 1. Dry-run the full scope

`--all-records` is a required acknowledgement that every stored/configured Triple Whale day will be refreshed. Without `--apply`, the command only reads credentials and the earliest stored date; it does not call Triple Whale or write PostgreSQL.

```bash
pnpm exec tsx scripts/resync-triple-whale-financials.ts --tenant-id 'default-tenant' --to '2026-08-14' --all-records
```

After the CLI separator fix is deployed, the package command is equivalent:

```bash
pnpm run triple-whale:repair-financials -- --tenant-id 'default-tenant' --to '2026-08-14' --all-records
```

Review every shop's `from`, `to`, and `chunks`. `from` is the earlier of its configured `syncFromDate` and oldest persisted daily stat.

## 2. Apply once

Only after approving the dry-run scope, add `--apply`:

```bash
pnpm exec tsx scripts/resync-triple-whale-financials.ts --tenant-id 'default-tenant' --to '2026-08-14' --all-records --apply
```

The command calls Triple Whale and upserts fresh daily records through the existing `syncStoreRange` path. It stops with a non-zero exit code on the first failed chunk. Re-run the dry-run and inspect logs before retrying an interrupted apply.

## 3. Backfill InkHub Actual Cost separately

Triple Whale repair does not populate the dashboard's Actual Cost card. Use the separate InkHub dry-run and enqueue commands in `docs/runbooks/inkhub-actual-cost-backfill.md` after reviewing that scope.

## 4. Verify

Expected Cost must satisfy this invariant after the Triple Whale repair:

```sql
SELECT count(*) AS invalid_cost_rows
FROM triple_whale_daily_stats
WHERE total_cost IS DISTINCT FROM cogs + shipping;
```

Expected result: `invalid_cost_rows = 0`.

Then verify MC Today and Yesterday against fresh Triple Whale Profile values, including:

```text
db.net_profit == provider.totalNetProfit.values.current
db.total_cost == db.cogs + db.shipping
```

InkHub verification remains separate: count READY/PENDING order costs and compare the Actual Cost card coverage.
