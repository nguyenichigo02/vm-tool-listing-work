-- AlterTable
ALTER TABLE "designs" ADD COLUMN "current_version" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "listings" ADD COLUMN "applied_design_version" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "listings" ADD COLUMN "block_printify_mockups" BOOLEAN NOT NULL DEFAULT true;

-- CreateTable
CREATE TABLE "design_versions" (
    "id" TEXT NOT NULL,
    "design_id" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "storage_path" TEXT NOT NULL,
    "preview_path" TEXT,
    "width" INTEGER NOT NULL,
    "height" INTEGER NOT NULL,
    "dpi" INTEGER,
    "file_size_bytes" INTEGER NOT NULL,
    "mime_type" TEXT NOT NULL,
    "note" TEXT,
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "design_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "listing_revisions" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "listing_id" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "summary" TEXT NOT NULL,
    "note" TEXT,
    "block_printify_mockups" BOOLEAN NOT NULL DEFAULT true,
    "design_id" TEXT,
    "design_version" INTEGER,
    "design_name" TEXT,
    "storage_path" TEXT,
    "preview_path" TEXT,
    "placement_snapshot" JSONB,
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "listing_revisions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "design_versions_design_id_version_key" ON "design_versions"("design_id", "version");
CREATE INDEX "design_versions_design_id_created_at_idx" ON "design_versions"("design_id", "created_at");
CREATE INDEX "listing_revisions_listing_id_created_at_idx" ON "listing_revisions"("listing_id", "created_at");
CREATE INDEX "listing_revisions_tenant_id_listing_id_idx" ON "listing_revisions"("tenant_id", "listing_id");

-- AddForeignKey
ALTER TABLE "design_versions" ADD CONSTRAINT "design_versions_design_id_fkey" FOREIGN KEY ("design_id") REFERENCES "designs"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "listing_revisions" ADD CONSTRAINT "listing_revisions_listing_id_fkey" FOREIGN KEY ("listing_id") REFERENCES "listings"("id") ON DELETE CASCADE ON UPDATE CASCADE;
