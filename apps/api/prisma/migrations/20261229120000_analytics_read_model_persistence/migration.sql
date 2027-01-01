-- R5.2 S6.1: platform analytics read-model persistence. PUBLIC schema only; no tenant schema or tenant table is touched.
-- Design: docs/audit/analytics-s6-materialized-read-model-design.md; contract and evidence: docs/audit/analytics-s6-1-persistence.md.
-- Rollback (not a Prisma migration; Prisma has no down step): prisma/rollbacks/20261229120000_analytics_read_model_persistence.down.sql

-- CreateEnum
CREATE TYPE "AnalyticsMetricRowStatus" AS ENUM ('ok', 'last_attempt_failed');

-- CreateEnum
CREATE TYPE "AnalyticsFailureReason" AS ENUM ('timeout', 'pool_capacity', 'schema_error', 'connection_error', 'unknown');

-- CreateEnum
CREATE TYPE "AnalyticsRunTrigger" AS ENUM ('schedule', 'operator');

-- CreateEnum
CREATE TYPE "AnalyticsRunOutcome" AS ENUM ('complete', 'partial', 'aborted');

-- CreateTable
CREATE TABLE "AnalyticsSchoolMetric" (
    "id" TEXT NOT NULL,
    "schoolId" TEXT NOT NULL,
    "metricKey" TEXT NOT NULL,
    "persona" "Persona",
    "definitionVersion" INTEGER NOT NULL,
    "value" INTEGER,
    "asOf" TIMESTAMP(3),
    "status" "AnalyticsMetricRowStatus" NOT NULL DEFAULT 'ok',
    "lastFailureReason" "AnalyticsFailureReason",
    "lastAttemptAt" TIMESTAMP(3),
    "refreshRunId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AnalyticsSchoolMetric_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AnalyticsRefreshRun" (
    "id" TEXT NOT NULL,
    "definitionVersion" INTEGER NOT NULL,
    "trigger" "AnalyticsRunTrigger" NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "finishedAt" TIMESTAMP(3),
    "outcome" "AnalyticsRunOutcome",
    "candidateSchools" INTEGER NOT NULL DEFAULT 0,
    "readSchools" INTEGER NOT NULL DEFAULT 0,
    "notProvisionedSchools" INTEGER NOT NULL DEFAULT 0,
    "unreadableSchools" INTEGER NOT NULL DEFAULT 0,
    "unreadableTimeout" INTEGER NOT NULL DEFAULT 0,
    "unreadablePoolCapacity" INTEGER NOT NULL DEFAULT 0,
    "unreadableSchemaError" INTEGER NOT NULL DEFAULT 0,
    "unreadableConnection" INTEGER NOT NULL DEFAULT 0,
    "unreadableUnknown" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AnalyticsRefreshRun_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AnalyticsSchoolMetric_schoolId_idx" ON "AnalyticsSchoolMetric"("schoolId");

-- CreateIndex
CREATE INDEX "AnalyticsSchoolMetric_definitionVersion_metricKey_idx" ON "AnalyticsSchoolMetric"("definitionVersion", "metricKey");

-- CreateIndex
CREATE INDEX "AnalyticsSchoolMetric_refreshRunId_idx" ON "AnalyticsSchoolMetric"("refreshRunId");

-- CreateIndex
CREATE INDEX "AnalyticsRefreshRun_startedAt_idx" ON "AnalyticsRefreshRun"("startedAt");

-- AddForeignKey
ALTER TABLE "AnalyticsSchoolMetric" ADD CONSTRAINT "AnalyticsSchoolMetric_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "School"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AnalyticsSchoolMetric" ADD CONSTRAINT "AnalyticsSchoolMetric_refreshRunId_fkey" FOREIGN KEY ("refreshRunId") REFERENCES "AnalyticsRefreshRun"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- ===== Hand-written part: Prisma does not model CHECK constraints or partial unique indexes. =====

-- One current value per school x metric x definition version (x persona for the persona dimension). A5: no history.
-- Two partial indexes instead of NULLS NOT DISTINCT so the migration does not depend on PostgreSQL 15+.
CREATE UNIQUE INDEX "AnalyticsSchoolMetric_current_nopersona_key"
    ON "AnalyticsSchoolMetric" ("schoolId", "metricKey", "definitionVersion") WHERE "persona" IS NULL;
CREATE UNIQUE INDEX "AnalyticsSchoolMetric_current_persona_key"
    ON "AnalyticsSchoolMetric" ("schoolId", "metricKey", "definitionVersion", "persona") WHERE "persona" IS NOT NULL;

-- Stored shape: a non-negative integer (booleans are 0/1) and the time it was read, or neither; a failed first attempt has neither.
ALTER TABLE "AnalyticsSchoolMetric"
    ADD CONSTRAINT "AnalyticsSchoolMetric_key_format_chk" CHECK ("metricKey" ~ '^[a-z][a-z0-9_]{0,63}$'),
    ADD CONSTRAINT "AnalyticsSchoolMetric_version_chk" CHECK ("definitionVersion" >= 1),
    ADD CONSTRAINT "AnalyticsSchoolMetric_value_chk" CHECK ("value" IS NULL OR "value" >= 0),
    ADD CONSTRAINT "AnalyticsSchoolMetric_value_asof_chk" CHECK (("value" IS NULL) = ("asOf" IS NULL)),
    ADD CONSTRAINT "AnalyticsSchoolMetric_status_chk" CHECK (
        ("status" = 'ok' AND "value" IS NOT NULL AND "lastFailureReason" IS NULL)
        OR ("status" = 'last_attempt_failed' AND "lastFailureReason" IS NOT NULL)
    );

-- Run summary: counts only; a run is finished exactly when it has an outcome; the coverage partition never exceeds the candidates, and a
-- `complete` run accounts for every candidate (partial and aborted runs may leave unprocessed candidates, so only <= holds for them).
ALTER TABLE "AnalyticsRefreshRun"
    ADD CONSTRAINT "AnalyticsRefreshRun_version_chk" CHECK ("definitionVersion" >= 1),
    ADD CONSTRAINT "AnalyticsRefreshRun_finished_outcome_chk" CHECK (("finishedAt" IS NULL) = ("outcome" IS NULL)),
    ADD CONSTRAINT "AnalyticsRefreshRun_counts_chk" CHECK (
        "candidateSchools" >= 0 AND "readSchools" >= 0 AND "notProvisionedSchools" >= 0 AND "unreadableSchools" >= 0
        AND "unreadableTimeout" >= 0 AND "unreadablePoolCapacity" >= 0 AND "unreadableSchemaError" >= 0
        AND "unreadableConnection" >= 0 AND "unreadableUnknown" >= 0
    ),
    ADD CONSTRAINT "AnalyticsRefreshRun_unreadable_sum_chk" CHECK (
        "unreadableSchools" = "unreadableTimeout" + "unreadablePoolCapacity" + "unreadableSchemaError" + "unreadableConnection" + "unreadableUnknown"
    ),
    ADD CONSTRAINT "AnalyticsRefreshRun_partition_chk" CHECK (
        "readSchools" + "unreadableSchools" + "notProvisionedSchools" <= "candidateSchools"
    ),
    ADD CONSTRAINT "AnalyticsRefreshRun_complete_coverage_chk" CHECK (
        "outcome" IS DISTINCT FROM 'complete'
        OR "readSchools" + "unreadableSchools" + "notProvisionedSchools" = "candidateSchools"
    );
