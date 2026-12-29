-- DISPOSABLE-DATABASE-ONLY rollback procedure for prisma/migrations/20261229120000_analytics_read_model_persistence. Not run by `prisma migrate deploy`.
-- This is evidence that the migration is reversible in test; it is NOT a production rollback runbook and establishes no production rollback capability.
-- Drops only the objects that migration created. Order: dependent table first. Destroys the read-model rows (they are derived data
-- that the S6.3 refresh rebuilds). Prisma cannot mark an applied migration as rolled back (`migrate resolve --rolled-back` refuses with P3012),
-- so after running this file also remove the migration's bookkeeping row, otherwise `migrate deploy` will not re-apply it:
--   DELETE FROM "_prisma_migrations" WHERE migration_name = '20261229120000_analytics_read_model_persistence';
DROP TABLE "AnalyticsSchoolMetric";
DROP TABLE "AnalyticsRefreshRun";
DROP TYPE "AnalyticsMetricRowStatus";
DROP TYPE "AnalyticsFailureReason";
DROP TYPE "AnalyticsRunTrigger";
DROP TYPE "AnalyticsRunOutcome";
