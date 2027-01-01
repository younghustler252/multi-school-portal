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

-- Backfill. School.timezone is authoritative for the CURRENT zone; the audit log is only used to recover the PAST, and only
-- where the audit log PROVES it. The migration FAILS CLOSED per school:
--   1. Every school gets a first row starting at its creation.
--   2. A school's recorded timezone changes (action "school.updated" with a timezone in newValue) are used ONLY if the whole
--      chain for that school is complete and consistent:
--        a. every change has a usable old zone and a usable new zone (present and not blank);
--        b. every change is dated after the school was created;
--        c. no two changes share the same instant (their order could not be proven);
--        d. the chain is continuous: each change's old zone equals the previous change's new zone.
--      If ANY of these fails the whole school is "unprovable": none of its audit changes are used and it gets ONE open row with
--      its current zone from its creation. A partial chain is never trusted, because the start of the history would be guessed.
--   3. For a complete chain the first row uses the first change's old zone and each change adds a row from the moment it was
--      logged; consecutive rows with the same zone are collapsed.
--   4. The final-zone check is kept: if the reconstructed latest zone does not equal School.timezone (a change that was never
--      logged, ...) the trail is not trusted either and that school gets the same single current-zone row from its creation.
--   Either way an old report for such a school is read in its current zone. Changes made before audit logging existed cannot be
--   recovered. Verify the result on a production-shaped copy before production (docs/backend/analytics-architecture-audit.md).
CREATE TEMP TABLE "_tzh_changes" AS
SELECT a."schoolId" AS school_id, a."createdAt" AS at,
       NULLIF(btrim(a."oldValue"->>'timezone'), '') AS old_tz,
       NULLIF(btrim(a."newValue"->>'timezone'), '') AS new_tz,
       a."userId" AS user_id
FROM "AuditLog" a
WHERE a."schoolId" IS NOT NULL AND a.action = 'school.updated' AND a."newValue"->>'timezone' IS NOT NULL;

CREATE TEMP TABLE "_tzh_unprovable" AS
SELECT DISTINCT x.school_id
FROM (
    SELECT c.school_id, c.at, c.old_tz, c.new_tz, s."createdAt" AS created_at,
           LAG(c.new_tz) OVER (PARTITION BY c.school_id ORDER BY c.at) AS prev_new_tz,
           LAG(c.at)     OVER (PARTITION BY c.school_id ORDER BY c.at) AS prev_at,
           ROW_NUMBER()  OVER (PARTITION BY c.school_id ORDER BY c.at) AS n
    FROM "_tzh_changes" c JOIN "School" s ON s.id = c.school_id
) x
WHERE x.old_tz IS NULL                                  -- (a) no usable old zone
   OR x.new_tz IS NULL                                  -- (a) no usable new zone
   OR x.at <= x.created_at                              -- (b) dated before or at creation
   OR x.prev_at = x.at                                  -- (c) same instant as the previous change
   OR (x.n > 1 AND x.old_tz <> x.prev_new_tz);          -- (d) discontinuity

DELETE FROM "_tzh_changes" WHERE school_id IN (SELECT school_id FROM "_tzh_unprovable");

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
DROP TABLE "_tzh_unprovable";
