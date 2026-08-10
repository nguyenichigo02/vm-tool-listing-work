# Triple Whale Current-Day Sync Fix

## Goal

Make the Triple Whale dashboard's current-day data match the provider by using
the full-day request window, aggregating the hourly chart, and keeping the
tenant's local reporting date separate from Triple Whale's current-day API date.

## Scope

- Default Triple Whale `todayHour` to `25` (the documented full-day value).
- Aggregate all hourly chart points when the response represents one current
  day; preserve the existing daily chart mapping for historical ranges.
- Keep historical API ranges unchanged.
- For a range containing the tenant's local trailing days, request the
  provider's current date for local yesterday and the next calendar date for
  local today, persisting each response under its local reporting date.
- Move the scheduled cursor back one local day so yesterday is reconciled on
  every scheduled run.
- Add regression tests for the request payload, hourly aggregation, historical
  ranges, trailing-day date remapping, and scheduled cursor behavior.
- Do not alter production data, run a sync, deploy, or add a database migration.

## Verification

1. Run the focused client and sync tests while developing (red, then green).
2. Run all Triple Whale tests.
3. Run the production build and `git diff --check`.
4. Review the final diff, commit, and push the approved change to `origin/main`.
