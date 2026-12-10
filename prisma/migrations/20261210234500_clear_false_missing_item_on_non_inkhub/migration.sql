-- Clear false-positive MISSING_ITEM_SYNC tags that were previously attached to items
-- routed to non-InkHub factories (CKF, MERCHIZE, CJDROPSHIPPING) on split orders.
UPDATE "ffm_order_items"
SET
  "issue_tag" = NULL,
  "factory_note" = NULLIF(
    BTRIM(
      REGEXP_REPLACE(
        COALESCE("factory_note", ''),
        'Thiếu item trên InkHub \([^)]*\) — kiểm tra SKU/Printify(\s*\|\s*)?',
        '',
        'g'
      )
    ),
    ''
  )
WHERE "issue_tag" = 'MISSING_ITEM_SYNC'
  AND "factory_code" IN ('CKF', 'MERCHIZE', 'CJDROPSHIPPING');
