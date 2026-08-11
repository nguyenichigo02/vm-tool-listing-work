CREATE TABLE "printify_catalog_snapshots" (
  "blueprint_id" INTEGER NOT NULL,
  "print_provider_id" INTEGER NOT NULL,
  "include_out_of_stock" BOOLEAN NOT NULL DEFAULT true,
  "variants" JSONB NOT NULL,
  "snapshot_hash" TEXT NOT NULL,
  "source_account_id" TEXT,
  "fetched_at" TIMESTAMP(3) NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "printify_catalog_snapshots_pkey"
    PRIMARY KEY ("blueprint_id", "print_provider_id", "include_out_of_stock")
);

CREATE INDEX "printify_catalog_snapshots_fetched_at_idx"
  ON "printify_catalog_snapshots"("fetched_at");

CREATE TABLE "printify_shop_variant_cache" (
  "printify_shop_id" TEXT NOT NULL,
  "blueprint_id" INTEGER NOT NULL,
  "print_provider_id" INTEGER NOT NULL,
  "variant_id" INTEGER NOT NULL,
  "sku" TEXT,
  "cost_cents" INTEGER NOT NULL DEFAULT 0,
  "is_available" BOOLEAN NOT NULL DEFAULT true,
  "fetched_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "printify_shop_variant_cache_pkey"
    PRIMARY KEY ("printify_shop_id", "blueprint_id", "print_provider_id", "variant_id"),
  CONSTRAINT "printify_shop_variant_cache_printify_shop_id_fkey"
    FOREIGN KEY ("printify_shop_id") REFERENCES "printify_shops"("id")
    ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "printify_shop_variant_cache_blueprint_id_print_provider_id_idx"
  ON "printify_shop_variant_cache"("blueprint_id", "print_provider_id");

INSERT INTO "printify_catalog_snapshots" (
  "blueprint_id",
  "print_provider_id",
  "include_out_of_stock",
  "variants",
  "snapshot_hash",
  "source_account_id",
  "fetched_at",
  "created_at",
  "updated_at"
)
SELECT
  legacy."blueprint_id",
  legacy."print_provider_id",
  true,
  jsonb_agg(
    jsonb_build_object(
      'id', legacy."variant_id",
      'title', legacy."color_name" || ' / ' || legacy."size",
      'options', jsonb_build_object('color', legacy."color_name", 'size', legacy."size"),
      'placeholders', '[]'::jsonb
    )
    ORDER BY legacy."variant_id"
  ),
  md5(string_agg(
    legacy."variant_id"::text || ':' || legacy."color_name" || ':' || legacy."size",
    ',' ORDER BY legacy."variant_id"
  )),
  NULL,
  MIN(legacy."fetched_at"),
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
FROM "printify_variant_cache" legacy
GROUP BY legacy."blueprint_id", legacy."print_provider_id"
ON CONFLICT ("blueprint_id", "print_provider_id", "include_out_of_stock") DO NOTHING;

WITH candidate_shop AS (
  SELECT
    t."printify_blueprint_id" AS blueprint_id,
    t."printify_print_provider_id" AS print_provider_id,
    MIN(ps."id") AS printify_shop_id
  FROM "store_mockup_templates" t
  JOIN "stores" s ON s."id" = t."store_id"
  JOIN "printify_shops" ps ON ps."id" = s."printify_shop_id"
  WHERE ps."disconnected" = false
  GROUP BY t."printify_blueprint_id", t."printify_print_provider_id"
  HAVING COUNT(DISTINCT ps."id") = 1
)
INSERT INTO "printify_shop_variant_cache" (
  "printify_shop_id",
  "blueprint_id",
  "print_provider_id",
  "variant_id",
  "sku",
  "cost_cents",
  "is_available",
  "fetched_at"
)
SELECT
  candidate.printify_shop_id,
  legacy."blueprint_id",
  legacy."print_provider_id",
  legacy."variant_id",
  legacy."sku",
  legacy."cost_cents",
  legacy."is_available",
  legacy."fetched_at"
FROM "printify_variant_cache" legacy
JOIN candidate_shop candidate
  ON candidate.blueprint_id = legacy."blueprint_id"
 AND candidate.print_provider_id = legacy."print_provider_id"
ON CONFLICT ("printify_shop_id", "blueprint_id", "print_provider_id", "variant_id")
DO NOTHING;
