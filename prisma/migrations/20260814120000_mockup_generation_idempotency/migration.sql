ALTER TABLE "mockup_jobs"
ADD COLUMN "generation_key" TEXT;

CREATE UNIQUE INDEX "mockup_jobs_generation_key_key"
ON "mockup_jobs"("generation_key");
