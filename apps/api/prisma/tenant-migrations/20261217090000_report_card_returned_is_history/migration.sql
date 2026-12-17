-- R2.3 (decision G1, option B): a RETURNED revision is frozen history, and the correction is a new revision.
-- R2.2 piece 3 made returned an open status that could be reopened in place (returned -> draft). R2.3 reverses that:
--   * returned is NOT open any more: it keeps its status, content and action history for ever, and it is outside the
--     one-open-revision-per-card index and the openRevisionId pointer check, so a correction revision (origin 'correction',
--     basedOnRevisionId = the returned one) can be opened beside it without touching it
--   * returned has no way out (returned -> draft is removed)
--   * a submitted revision that its submitter recalls (submitted -> draft) may clear contentHash: it is editable again and is
--     stamped again on the next submit; nothing else about the freeze rules changes
--   * data: an openRevisionId that points at a returned revision is cleared. R2.2 had no code that returns a revision, so this
--     changes no row in any school today; it only keeps the pointer rule true for a database that was written by hand.
-- No revision, action or release row is changed.
UPDATE "ReportCard" SET "openRevisionId" = NULL
WHERE "openRevisionId" IN (SELECT "id" FROM "ReportCardRevision" WHERE "status" = 'returned');

DROP INDEX "ReportCardRevision_one_open_per_card";
CREATE UNIQUE INDEX "ReportCardRevision_one_open_per_card" ON "ReportCardRevision"("reportCardId") WHERE "status" IN ('draft', 'submitted', 'under_review', 'approved');

CREATE OR REPLACE FUNCTION "report_card_revision_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    moved boolean;
    editing boolean;
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'report card revision % cannot be deleted: revisions are history', OLD."id" USING ERRCODE = 'restrict_violation';
    END IF;

    IF TG_OP = 'INSERT' THEN
        IF NEW."status" <> 'draft' AND NOT (NEW."origin" = 'backfill' AND NEW."status" = 'released') THEN
            RAISE EXCEPTION 'a new report card revision starts as a draft (got %, origin %)', NEW."status", NEW."origin" USING ERRCODE = 'check_violation';
        END IF;
        -- no status-specific metadata without the transition: a new draft carries none, and a backfilled released revision
        -- carries only its release stamps (never submission, approval, supersession or withdrawal it did not go through here)
        IF NEW."submittedById" IS NOT NULL OR NEW."submittedAt" IS NOT NULL
           OR NEW."approvedById" IS NOT NULL OR NEW."approvedAt" IS NOT NULL
           OR NEW."supersededAt" IS NOT NULL
           OR NEW."withdrawnById" IS NOT NULL OR NEW."withdrawnAt" IS NOT NULL OR NEW."withdrawReason" IS NOT NULL
           OR (NEW."status" = 'draft' AND (NEW."releasedById" IS NOT NULL OR NEW."releasedAt" IS NOT NULL OR NEW."releaseId" IS NOT NULL)) THEN
            RAISE EXCEPTION 'a new % report card revision cannot carry status metadata of a transition it has not made', NEW."status" USING ERRCODE = 'restrict_violation';
        END IF;
        RETURN NEW;
    END IF;

    IF NEW."id" <> OLD."id" OR NEW."reportCardId" <> OLD."reportCardId" OR NEW."revisionNumber" <> OLD."revisionNumber"
       OR NEW."origin" <> OLD."origin" OR NEW."basedOnRevisionId" IS DISTINCT FROM OLD."basedOnRevisionId"
       OR NEW."createdAt" <> OLD."createdAt" OR NEW."createdById" IS DISTINCT FROM OLD."createdById" THEN
        RAISE EXCEPTION 'the identity of report card revision % cannot change', OLD."id" USING ERRCODE = 'restrict_violation';
    END IF;

    moved := NEW."status" <> OLD."status";

    -- A draft that stays a draft may have its content edited, and nothing else: status-specific metadata (submitted, approved,
    -- released, superseded, withdrawn stamps, releaseId, withdrawReason) is checked below for every update, drafts included.
    editing := OLD."status" = 'draft' AND NOT moved;

    IF OLD."status" = 'draft' AND moved AND NEW."status" NOT IN ('submitted', 'released', 'discarded') THEN
        RAISE EXCEPTION 'report card revision %: % -> % is not allowed', OLD."id", OLD."status", NEW."status" USING ERRCODE = 'check_violation';
    END IF;

    -- Content is frozen by the UPDATE that leaves draft, not after it: that UPDATE may stamp the contentHash (computed on freezing)
    -- but cannot change anything else, otherwise a draft could be edited and submitted in the same statement.
    IF OLD."status" <> 'draft' AND NEW."contentHash" IS DISTINCT FROM OLD."contentHash"
       AND NOT (OLD."status" = 'submitted' AND NEW."status" = 'draft' AND NEW."contentHash" IS NULL) THEN
        RAISE EXCEPTION 'report card revision % is % and its content cannot change', OLD."id", OLD."status" USING ERRCODE = 'restrict_violation';
    END IF;

    IF NOT editing AND (NEW."snapshot" IS DISTINCT FROM OLD."snapshot" OR NEW."sourceFingerprint" IS DISTINCT FROM OLD."sourceFingerprint"
       OR NEW."teacherRemark" IS DISTINCT FROM OLD."teacherRemark" OR NEW."principalRemark" IS DISTINCT FROM OLD."principalRemark"
       OR NEW."totalScore" IS DISTINCT FROM OLD."totalScore" OR NEW."averageScore" IS DISTINCT FROM OLD."averageScore"
       OR NEW."position" IS DISTINCT FROM OLD."position" OR NEW."totalStudents" IS DISTINCT FROM OLD."totalStudents"
       OR NEW."templateVersionId" IS DISTINCT FROM OLD."templateVersionId" OR NEW."brandingSnapshotId" IS DISTINCT FROM OLD."brandingSnapshotId"
       OR NEW."incompleteOverride" IS DISTINCT FROM OLD."incompleteOverride"
       OR NEW."missingSubjects" IS DISTINCT FROM OLD."missingSubjects" OR NEW."amendmentReason" IS DISTINCT FROM OLD."amendmentReason") THEN
        RAISE EXCEPTION 'report card revision % is % and its content cannot change', OLD."id", OLD."status" USING ERRCODE = 'restrict_violation';
    END IF;

    IF moved AND OLD."status" <> 'draft' AND (OLD."status", NEW."status") NOT IN (
        ('submitted', 'under_review'), ('submitted', 'returned'), ('submitted', 'draft'),
        ('under_review', 'returned'), ('under_review', 'approved'),
        ('approved', 'released'), ('approved', 'replaced'),
        ('released', 'superseded'), ('released', 'withdrawn')) THEN
        RAISE EXCEPTION 'report card revision %: % -> % is not allowed', OLD."id", OLD."status", NEW."status" USING ERRCODE = 'check_violation';
    END IF;

    IF (NEW."submittedById" IS DISTINCT FROM OLD."submittedById" OR NEW."submittedAt" IS DISTINCT FROM OLD."submittedAt") AND NOT (moved AND NEW."status" = 'submitted')
       OR (NEW."approvedById" IS DISTINCT FROM OLD."approvedById" OR NEW."approvedAt" IS DISTINCT FROM OLD."approvedAt") AND NOT (moved AND NEW."status" = 'approved')
       OR (NEW."releasedById" IS DISTINCT FROM OLD."releasedById" OR NEW."releasedAt" IS DISTINCT FROM OLD."releasedAt" OR NEW."releaseId" IS DISTINCT FROM OLD."releaseId") AND NOT (moved AND NEW."status" = 'released')
       OR NEW."supersededAt" IS DISTINCT FROM OLD."supersededAt" AND NOT (moved AND NEW."status" = 'superseded')
       OR (NEW."withdrawnById" IS DISTINCT FROM OLD."withdrawnById" OR NEW."withdrawnAt" IS DISTINCT FROM OLD."withdrawnAt" OR NEW."withdrawReason" IS DISTINCT FROM OLD."withdrawReason") AND NOT (moved AND NEW."status" = 'withdrawn') THEN
        RAISE EXCEPTION 'report card revision % is %: only the stamps of the status it moves into may be set', OLD."id", OLD."status" USING ERRCODE = 'restrict_violation';
    END IF;

    RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION "report_card_pointers_check"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    card_id text;
    released_ptr text;
    open_ptr text;
BEGIN
    IF TG_TABLE_NAME = 'ReportCard' THEN card_id := NEW."id"; ELSE card_id := NEW."reportCardId"; END IF;
    SELECT "releasedRevisionId", "openRevisionId" INTO released_ptr, open_ptr FROM "ReportCard" WHERE "id" = card_id;
    IF NOT FOUND THEN RETURN NULL; END IF;

    IF (released_ptr IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "ReportCardRevision" WHERE "id" = released_ptr AND "status" = 'released'))
       OR EXISTS (SELECT 1 FROM "ReportCardRevision" WHERE "reportCardId" = card_id AND "status" = 'released' AND "id" IS DISTINCT FROM released_ptr) THEN
        RAISE EXCEPTION 'report card %: releasedRevisionId must name its released revision', card_id USING ERRCODE = 'check_violation';
    END IF;
    IF (open_ptr IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "ReportCardRevision" WHERE "id" = open_ptr AND "status" IN ('draft', 'submitted', 'under_review', 'approved')))
       OR EXISTS (SELECT 1 FROM "ReportCardRevision" WHERE "reportCardId" = card_id AND "status" IN ('draft', 'submitted', 'under_review', 'approved') AND "id" IS DISTINCT FROM open_ptr) THEN
        RAISE EXCEPTION 'report card %: openRevisionId must name its open revision', card_id USING ERRCODE = 'check_violation';
    END IF;
    RETURN NULL;
END $$;
