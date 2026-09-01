CREATE INDEX "publish_jobs_stage_status_next_retry_at_idx"
ON "publish_jobs"("stage", "status", "next_retry_at");
