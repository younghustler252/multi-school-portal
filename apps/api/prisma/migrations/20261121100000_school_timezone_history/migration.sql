-- Analytics: effective-dated school time zones (so a zone change never reinterprets old reports).
-- Timestamps follow the repository convention: TIMESTAMP(3) holding UTC.

CREATE TABLE "SchoolTimezoneHistory" (
    "id" TEXT NOT NULL,
    "schoolId" TEXT NOT NULL,
    "timezone" TEXT NOT NULL,
    "effectiveFrom" TIMESTAMP(3) NOT NULL,
    "effectiveTo" TIMESTAMP(3),
    "changedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SchoolTimezoneHistory_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "SchoolTimezoneHistory_schoolId_effectiveFrom_key" ON "SchoolTimezoneHistory"("schoolId", "effectiveFrom");
CREATE INDEX "SchoolTimezoneHistory_schoolId_effectiveTo_idx" ON "SchoolTimezoneHistory"("schoolId", "effectiveTo");

ALTER TABLE "SchoolTimezoneHistory" ADD CONSTRAINT "SchoolTimezoneHistory_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "School"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Backfill. School.timezone is authoritative for the CURRENT zone; the audit log is only used to recover the PAST.
--   1. Every school gets a first row starting at its creation. Where the audit log recorded a timezone change
--      (action "school.updated" with a timezone in newValue), that row uses the zone BEFORE the earliest recorded change,
--      and each recorded change adds a row from the moment it was logged.
--   2. Consecutive rows with the same zone are collapsed (an audit entry with no usable old value must not create a fake change).
--   3. If the reconstructed latest zone does not equal School.timezone (a change that was never logged, a log entry dated before
--      the school existed, ...) the trail is not trusted: that school gets ONE open row with its current zone from its creation.
--      That means an old report for such a school is read in its current zone. Changes made before audit logging existed
--      cannot be recovered. Verify the result on staging before production (see docs/backend/analytics-architecture-audit.md).
CREATE TEMP TABLE "_tzh_changes" AS
SELECT a."schoolId" AS school_id, a."createdAt" AS at, a."oldValue"->>'timezone' AS old_tz, a."newValue"->>'timezone' AS new_tz, a."userId" AS user_id
FROM "AuditLog" a
WHERE a."schoolId" IS NOT NULL AND a.action = 'school.updated' AND a."newValue"->>'timezone' IS NOT NULL;

CREATE TEMP TABLE "_tzh_raw" AS
SELECT s.id AS school_id,
       COALESCE((SELECT c.old_tz FROM "_tzh_changes" c WHERE c.school_id = s.id AND c.old_tz IS NOT NULL ORDER BY c.at ASC LIMIT 1), s.timezone) AS tz,
       s."createdAt" AS effective_from,
       NULL::text AS changed_by
FROM "School" s
UNION ALL
SELECT c.school_id, c.new_tz, c.at, c.user_id
FROM "_tzh_changes" c JOIN "School" s ON s.id = c.school_id
WHERE c.at > s."createdAt";

CREATE TEMP TABLE "_tzh_rows" AS
SELECT x.school_id, x.tz, x.effective_from, x.changed_by
FROM (SELECT r.*, LAG(r.tz) OVER (PARTITION BY r.school_id ORDER BY r.effective_from) AS prev_tz FROM "_tzh_raw" r) x
WHERE x.prev_tz IS NULL OR x.prev_tz <> x.tz;

CREATE TEMP TABLE "_tzh_untrusted" AS
SELECT l.school_id
FROM (SELECT DISTINCT ON (school_id) school_id, tz FROM "_tzh_rows" ORDER BY school_id, effective_from DESC) l
JOIN "School" s ON s.id = l.school_id
WHERE l.tz <> s.timezone;

DELETE FROM "_tzh_rows" WHERE school_id IN (SELECT school_id FROM "_tzh_untrusted");
INSERT INTO "_tzh_rows" (school_id, tz, effective_from, changed_by)
SELECT s.id, s.timezone, s."createdAt", NULL FROM "School" s WHERE s.id IN (SELECT school_id FROM "_tzh_untrusted");

INSERT INTO "SchoolTimezoneHistory" ("id", "schoolId", "timezone", "effectiveFrom", "effectiveTo", "changedById", "createdAt")
SELECT gen_random_uuid()::text, r.school_id, r.tz, r.effective_from,
       LEAD(r.effective_from) OVER (PARTITION BY r.school_id ORDER BY r.effective_from),
       r.changed_by, CURRENT_TIMESTAMP
FROM "_tzh_rows" r
ON CONFLICT ("schoolId", "effectiveFrom") DO NOTHING;

DROP TABLE "_tzh_untrusted";
DROP TABLE "_tzh_rows";
DROP TABLE "_tzh_raw";
DROP TABLE "_tzh_changes";
