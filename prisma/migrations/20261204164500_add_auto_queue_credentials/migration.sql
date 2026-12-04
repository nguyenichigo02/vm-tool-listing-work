-- CreateTable
CREATE TABLE IF NOT EXISTS "auto_queue_credentials" (
    "tenant_id" TEXT NOT NULL,
    "lark_app_id" TEXT,
    "lark_app_secret_enc" BYTEA,
    "trello_api_key_enc" BYTEA,
    "trello_token_enc" BYTEA,
    "encryption_key_id" TEXT,
    "updated_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "auto_queue_credentials_pkey" PRIMARY KEY ("tenant_id")
);

-- AddForeignKey
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'auto_queue_credentials_tenant_id_fkey'
    ) THEN
        ALTER TABLE "auto_queue_credentials"
        ADD CONSTRAINT "auto_queue_credentials_tenant_id_fkey"
        FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;
