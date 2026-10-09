# Wizard asset retention

The weekly worker evaluates complete wizards, rather than individual designs.

- Successful: every selected independent design / light-dark pair has an ACTIVE
  listing whose latest publish attempt succeeded. The final successful completion
  must be at least 30 days old. Keep the wizard history, independent thumbnail
  snapshot, listings, variants and orders; delete its intermediate wizard data,
  mockup jobs, publish attempts/jobs, and exclusively owned design records/files.
- Abandoned: no successfully published listing and no linked Shopify product;
  the wizard and its design/job/publish activity have been idle for at least 30 days.
  Delete its local assets, failed listing records and wizard data.
- Partial or previously published wizards, active jobs/attempts/outboxes, recent
  activity, shared artwork, library/template sources and external attachment
  references are protected. Shared designs are detached from archived history so
  the last remaining wizard can eventually remove the original artwork.

The cleanup only deletes local storage. Active Printify artwork and Shopify product
media stay on their providers. Exclusive draft-uploaded library items are cleaned;
template/library sources referenced elsewhere remain available.

Each deletion persists a wizard manifest and lease before removing files. Successful
wizards save all retained thumbnails first. Interrupted deletions resume the same
manifest. Older, already-committed design purge manifests are completed before new
wizard work is selected.

## Upgrade and verification

Apply migrations and regenerate the Prisma client before starting the new worker:

```sh
pnpm exec prisma migrate deploy
pnpm exec prisma generate
pnpm retention:dry-run
```

Dry-run reads database/files and estimates thumbnails in memory; it does not write,
delete, or call remote providers. Output now reports scanned/eligible/skipped
**wizards**, shared designs retained, and estimated local bytes.

```sh
pnpm retention:dry-run --max-wizards 25
pnpm retention:dry-run --debug-unclassified
```

`--max-wizards` bounds eligible wizards per batch, including dry-run. The one-off
script follows continuation cursors through all batches; `--max-designs` remains a
compatibility alias. The debug command groups unrecognized design upload paths.
Database-owned filenames below `originals/` and `previews/` do not need to start
with the design ID; other paths still require explicit classification.

Actual deletion remains opt-in:

```sh
pnpm retention:dry-run --delete
```

The weekly scheduler runs Sunday at 03:00 Asia/Ho_Chi_Minh, with bounded continuation
jobs. `LISTING_ASSET_RETENTION_SCHEDULER_ENABLED=true` enables scheduling;
`LISTING_ASSET_RETENTION_DELETE_ENABLED=true` enables deletion (default false).
`LISTING_ASSET_RETENTION_MAX_WIZARDS_PER_RUN` sets the per-job budget (default 25,
maximum 200). The old MAX_DESIGNS_PER_RUN variable remains a fallback.

Archived Step 5 reads only its thumbnail/history snapshot and links to retained
listings. Editing, generating mockups, retrying or force-republishing a purged
wizard is refused.
