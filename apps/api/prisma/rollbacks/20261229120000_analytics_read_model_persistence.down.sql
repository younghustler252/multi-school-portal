-- Rollback for prisma/migrations/20261229120000_analytics_read_model_persistence. Not run by `prisma migrate deploy`.
-- Drops only the objects that migration created. Order: dependent table first. Destroys the read-model rows (they are derived data
-- that the S6.3 refresh rebuilds). After running it against a database that has the migration recorded, mark the migration rolled back:
--   prisma migrate resolve --rolled-back 20261229120000_analytics_read_model_persistence
DROP TABLE "AnalyticsSchoolMetric";
DROP TABLE "AnalyticsRefreshRun";
DROP TYPE "AnalyticsMetricRowStatus";
DROP TYPE "AnalyticsFailureReason";
DROP TYPE "AnalyticsRunTrigger";
DROP TYPE "AnalyticsRunOutcome";
