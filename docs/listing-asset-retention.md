# Wizard asset retention

The weekly worker evaluates complete wizards, then independently cleans unused
design uploads that have no remaining references.

- Successful: every selected independent design / light-dark pair has an ACTIVE
  listing whose latest publish attempt succeeded. The final successful completion
  must be at least 7 days old. Keep the wizard history, independent thumbnail
  snapshot, listings, variants and orders; delete its intermediate wizard data,
  mockup jobs, publish attempts/jobs, and exclusively owned design records/files.
- Abandoned: no successfully published listing and no linked Shopify product;
  the wizard and its design/job/publish activity have been idle for at least 7 days.
  Delete its local assets, failed listing records and wizard data.
- Partial or previously published wizards, active jobs/attempts/outboxes, recent
  activity, shared artwork, library/template sources and external attachment
  references are protected. Shared designs are detached from archived history so
  the last remaining wizard can eventually remove the original artwork.

- Unused designs: both upload time and last update must be more than 7 days old.
  A soft-deleted design must also have been deleted more than 7 days ago. A design
  referenced by any wizard, wizard design row, mockup job, listing or design usage
  is never selected by this branch, regardless of the reference's status. Original,
  preview and design-specific normalized Printify files are removed, then the
  design record is hard-deleted and an audit event is saved. This is permanent:
  old unused artwork disappears from the Designs library and cannot be reused.
  Paths shared with another design, mockup image, library/template source or
  mailbox attachment are protected, including local public URL references.

The cleanup only deletes local storage. Active Printify artwork and Shopify product
media stay on their providers. Exclusive draft-uploaded library items are cleaned;
template/library sources referenced elsewhere remain available.

Each deletion persists a wizard manifest and lease before removing files. Successful
wizards save all retained thumbnails first. Interrupted deletions resume the same
manifest. Older, already-committed design purge manifests are completed before new
wizard work is selected.
Unused-design purges use a separate manifest track with the same design-selection
lock, a row lock, leases and per-file checkpoints. They recheck references when
claiming, before deleting files and when removing the row. Interrupted unused
purges resume their saved file list, while protecting any references found later.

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
It also reports `scannedUnusedDesigns`, `eligibleUnusedDesigns`,
`purgedUnusedDesigns` and `skippedUnusedDesigns` separately; the general design/file
totals include both phases. No production data is deleted by a dry-run.

```sh
pnpm retention:dry-run --max-wizards 25
pnpm retention:dry-run --debug-unclassified
```

`--max-wizards` bounds eligible wizards per batch, including dry-run, and sets the
unused-design scan budget per batch. Skipped unused designs consume that budget
and cursors advance past them to prevent starvation. The one-off script follows
both wizard and unused-design cursors through all batches; `--max-designs` remains a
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
Unused-design continuation jobs run only that phase; they do not rescan wizards.
The same scheduler/deletion flags control both phases. With a weekly schedule,
an eligible unused design is normally removed 7–14 days after its last activity.

Archived Step 5 reads only its thumbnail/history snapshot and links to retained
listings. Editing, generating mockups, retrying or force-republishing a purged
wizard is refused.
