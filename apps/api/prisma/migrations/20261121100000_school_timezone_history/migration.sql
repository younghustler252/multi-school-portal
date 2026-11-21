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

-- Backfill. Every school gets a first row starting at its creation. Where the audit log recorded a timezone change
-- (action "school.updated" with a timezone in newValue), the first row uses the zone BEFORE the earliest recorded change,
-- and each recorded change adds a row from the moment it was logged. Schools with no recorded change get one open row
-- with their current zone. Changes made before audit logging existed cannot be recovered.
WITH changes AS (
    SELECT a."schoolId" AS school_id,
           a."createdAt" AS at,
           a."oldValue"->>'timezone' AS old_tz,
           a."newValue"->>'timezone' AS new_tz,
           a."userId" AS user_id
    FROM "AuditLog" a
    WHERE a."schoolId" IS NOT NULL
      AND a.action = 'school.updated'
      AND a."newValue"->>'timezone' IS NOT NULL
), rows AS (
    SELECT s.id AS school_id,
           COALESCE((SELECT c.old_tz FROM changes c WHERE c.school_id = s.id AND c.old_tz IS NOT NULL ORDER BY c.at ASC LIMIT 1), s.timezone) AS tz,
           s."createdAt" AS effective_from,
           NULL::text AS changed_by
    FROM "School" s
    UNION ALL
    SELECT c.school_id, c.new_tz, c.at, c.user_id
    FROM changes c
    JOIN "School" s ON s.id = c.school_id
    WHERE c.at > s."createdAt"
)
INSERT INTO "SchoolTimezoneHistory" ("id", "schoolId", "timezone", "effectiveFrom", "effectiveTo", "changedById", "createdAt")
SELECT gen_random_uuid()::text, r.school_id, r.tz, r.effective_from,
       LEAD(r.effective_from) OVER (PARTITION BY r.school_id ORDER BY r.effective_from),
       r.changed_by, CURRENT_TIMESTAMP
FROM rows r
ON CONFLICT ("schoolId", "effectiveFrom") DO NOTHING;
