-- R2.2 EXPAND (additive only): immutable report card revisions.
-- A ReportCard row becomes a stable slot (student + term). Each version of its content is a ReportCardRevision; what happened to it
-- is an append-only ReportCardAction; a release of a class is a ReportRelease. No existing row or column is changed here:
-- the legacy ReportCard columns stay as they are (the application dual-writes them until the separate contract migration).
-- Backfilling revisions from existing cards is NOT done here: it is the idempotent per-tenant job in
-- src/modules/report-cards/migration/report-card-backfill.ts (see docs/backend/modules/report-cards.md "Rollout").
-- Rollback of this migration (before any revision exists): drop the three new tables, the two ReportCard columns and the functions below.

-- ReportRelease ---------------------------------------------------------------------------------------------------------------
CREATE TABLE "ReportRelease" (
    "id"           TEXT NOT NULL,
    "classId"      TEXT NOT NULL,
    "termId"       TEXT NOT NULL,
    "mode"         TEXT NOT NULL DEFAULT 'manual',
    "scheduledFor" TIMESTAMP(3),
    "policy"       TEXT NOT NULL,
    "readiness"    JSONB,
    "actorId"      TEXT,
    "createdAt"    TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ReportRelease_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ReportRelease_mode_check" CHECK ("mode" IN ('manual', 'scheduled')),
    -- PD-3: a first release of a class always includes every student's card; partial release is not allowed
    CONSTRAINT "ReportRelease_policy_check" CHECK ("policy" = 'all_required')
);
CREATE INDEX "ReportRelease_classId_termId_idx" ON "ReportRelease"("classId", "termId");
ALTER TABLE "ReportRelease" ADD CONSTRAINT "ReportRelease_termId_fkey" FOREIGN KEY ("termId") REFERENCES "Term"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ReportCardRevision ----------------------------------------------------------------------------------------------------------
CREATE TABLE "ReportCardRevision" (
    "id"                 TEXT NOT NULL,
    "reportCardId"       TEXT NOT NULL,
    "revisionNumber"     INTEGER NOT NULL,
    "status"             TEXT NOT NULL DEFAULT 'draft',
    "origin"             TEXT NOT NULL,
    "basedOnRevisionId"  TEXT,
    "snapshot"           JSONB NOT NULL,
    "sourceFingerprint"  TEXT[] DEFAULT ARRAY[]::TEXT[],
    "teacherRemark"      TEXT,
    "principalRemark"    TEXT,
    "totalScore"         DOUBLE PRECISION,
    "averageScore"       DOUBLE PRECISION,
    "position"           INTEGER,
    "totalStudents"      INTEGER,
    "templateVersionId"  TEXT,
    "brandingSnapshotId" TEXT,
    "contentHash"        TEXT,
    "incompleteOverride" BOOLEAN NOT NULL DEFAULT false,
    "missingSubjects"    JSONB,
    "amendmentReason"    TEXT,
    "withdrawReason"     TEXT,
    "releaseId"          TEXT,
    "createdById"        TEXT,
    "createdAt"          TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt"          TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "submittedById"      TEXT,
    "submittedAt"        TIMESTAMP(3),
    "approvedById"       TEXT,
    "approvedAt"         TIMESTAMP(3),
    "releasedById"       TEXT,
    "releasedAt"         TIMESTAMP(3),
    "supersededAt"       TIMESTAMP(3),
    "withdrawnById"      TEXT,
    "withdrawnAt"        TIMESTAMP(3),
    CONSTRAINT "ReportCardRevision_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ReportCardRevision_revisionNumber_check" CHECK ("revisionNumber" >= 1),
    CONSTRAINT "ReportCardRevision_status_check" CHECK ("status" IN ('draft', 'submitted', 'under_review', 'returned', 'approved', 'released', 'superseded', 'withdrawn', 'replaced', 'discarded')),
    CONSTRAINT "ReportCardRevision_origin_check" CHECK ("origin" IN ('generated', 'correction', 'amendment', 'backfill')),
    CONSTRAINT "ReportCardRevision_basedOn_not_self_check" CHECK ("basedOnRevisionId" IS NULL OR "basedOnRevisionId" <> "id")
);
CREATE UNIQUE INDEX "ReportCardRevision_reportCardId_revisionNumber_key" ON "ReportCardRevision"("reportCardId", "revisionNumber");
-- (reportCardId, id) is unique so ReportCard's pointers and ReportCardAction can reference a revision OF THE SAME CARD
CREATE UNIQUE INDEX "ReportCardRevision_reportCardId_id_key" ON "ReportCardRevision"("reportCardId", "id");
CREATE INDEX "ReportCardRevision_releaseId_idx" ON "ReportCardRevision"("releaseId");
-- Invariants 1 and 2: at most one released and at most one open revision per card (Prisma cannot declare partial indexes)
CREATE UNIQUE INDEX "ReportCardRevision_one_released_per_card" ON "ReportCardRevision"("reportCardId") WHERE "status" = 'released';
CREATE UNIQUE INDEX "ReportCardRevision_one_open_per_card" ON "ReportCardRevision"("reportCardId") WHERE "status" IN ('draft', 'submitted', 'under_review', 'approved');

ALTER TABLE "ReportCardRevision" ADD CONSTRAINT "ReportCardRevision_reportCardId_fkey" FOREIGN KEY ("reportCardId") REFERENCES "ReportCard"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- the revision an amendment is based on belongs to the same card (MATCH SIMPLE: a null basedOnRevisionId is not checked)
ALTER TABLE "ReportCardRevision" ADD CONSTRAINT "ReportCardRevision_basedOn_fkey" FOREIGN KEY ("reportCardId", "basedOnRevisionId") REFERENCES "ReportCardRevision"("reportCardId", "id") ON DELETE RESTRICT ON UPDATE NO ACTION;
ALTER TABLE "ReportCardRevision" ADD CONSTRAINT "ReportCardRevision_releaseId_fkey" FOREIGN KEY ("releaseId") REFERENCES "ReportRelease"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ReportCardAction ------------------------------------------------------------------------------------------------------------
CREATE TABLE "ReportCardAction" (
    "id"               TEXT NOT NULL,
    "reportCardId"     TEXT NOT NULL,
    "revisionId"       TEXT NOT NULL,
    "action"           TEXT NOT NULL,
    "step"             TEXT,
    "actorId"          TEXT,
    "reason"           TEXT,
    "fromStatus"       TEXT,
    "toStatus"         TEXT,
    "contentHash"      TEXT,
    "refersToActionId" TEXT,
    "releaseId"        TEXT,
    "createdAt"        TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ReportCardAction_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ReportCardAction_action_check" CHECK ("action" IN ('generate', 'rebuild', 'remark', 'submit', 'claim', 'return', 'approve', 'invalidate', 'clarify', 'recall', 'correct_open', 'replace', 'release', 'withdraw', 'amend_open', 'discard', 'supersede')),
    -- Invariant 7: an invalidation always names the action it cancels
    CONSTRAINT "ReportCardAction_invalidate_refers_check" CHECK ("action" <> 'invalidate' OR "refersToActionId" IS NOT NULL)
);
CREATE INDEX "ReportCardAction_revisionId_createdAt_idx" ON "ReportCardAction"("revisionId", "createdAt");
CREATE INDEX "ReportCardAction_reportCardId_createdAt_idx" ON "ReportCardAction"("reportCardId", "createdAt");
ALTER TABLE "ReportCardAction" ADD CONSTRAINT "ReportCardAction_reportCardId_fkey" FOREIGN KEY ("reportCardId") REFERENCES "ReportCard"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- the action's revision belongs to the action's card
ALTER TABLE "ReportCardAction" ADD CONSTRAINT "ReportCardAction_revision_fkey" FOREIGN KEY ("reportCardId", "revisionId") REFERENCES "ReportCardRevision"("reportCardId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ReportCardAction" ADD CONSTRAINT "ReportCardAction_refersToActionId_fkey" FOREIGN KEY ("refersToActionId") REFERENCES "ReportCardAction"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ReportCardAction" ADD CONSTRAINT "ReportCardAction_releaseId_fkey" FOREIGN KEY ("releaseId") REFERENCES "ReportRelease"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ReportCard: the two pointers ------------------------------------------------------------------------------------------------
ALTER TABLE "ReportCard" ADD COLUMN "releasedRevisionId" TEXT;
ALTER TABLE "ReportCard" ADD COLUMN "openRevisionId" TEXT;
-- Invariant 4: composite keys, so a pointer can only name a revision of THIS card (MATCH SIMPLE: a null pointer is not checked)
ALTER TABLE "ReportCard" ADD CONSTRAINT "ReportCard_releasedRevision_fkey" FOREIGN KEY ("id", "releasedRevisionId") REFERENCES "ReportCardRevision"("reportCardId", "id") ON DELETE RESTRICT ON UPDATE NO ACTION;
ALTER TABLE "ReportCard" ADD CONSTRAINT "ReportCard_openRevision_fkey" FOREIGN KEY ("id", "openRevisionId") REFERENCES "ReportCardRevision"("reportCardId", "id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- Invariant 3: a revision that is not a draft never changes its content; it may only move along the allowed status edges,
-- stamping the columns that belong to the status it moves into. Identity never changes. Revisions are never deleted.
-- A new revision starts as a draft; only the backfill may insert history (released or draft, origin = 'backfill').
CREATE FUNCTION "report_card_revision_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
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
    IF OLD."status" <> 'draft' AND NEW."contentHash" IS DISTINCT FROM OLD."contentHash" THEN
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

CREATE TRIGGER "ReportCardRevision_guard" BEFORE INSERT OR UPDATE OR DELETE ON "ReportCardRevision"
    FOR EACH ROW EXECUTE FUNCTION "report_card_revision_guard"();

-- Invariant 5: the pointers agree with the statuses, checked at COMMIT (a release may move statuses and pointers in any order).
-- releasedRevisionId names the card's only released revision (or is null when it has none); openRevisionId names its only open one.
CREATE FUNCTION "report_card_pointers_check"() RETURNS trigger LANGUAGE plpgsql AS $$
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

CREATE CONSTRAINT TRIGGER "ReportCard_pointers_coherent" AFTER INSERT OR UPDATE OF "releasedRevisionId", "openRevisionId" ON "ReportCard"
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "report_card_pointers_check"();
CREATE CONSTRAINT TRIGGER "ReportCardRevision_pointers_coherent" AFTER INSERT OR UPDATE OF "status" ON "ReportCardRevision"
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "report_card_pointers_check"();

-- Invariant 6: history rows are append-only (actions and releases). Corrections are new rows, never edits.
CREATE FUNCTION "report_history_append_only"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION '% is append-only: % is not allowed', TG_TABLE_NAME, TG_OP USING ERRCODE = 'restrict_violation';
END $$;

CREATE TRIGGER "ReportCardAction_append_only" BEFORE UPDATE OR DELETE ON "ReportCardAction"
    FOR EACH ROW EXECUTE FUNCTION "report_history_append_only"();
CREATE TRIGGER "ReportCardAction_no_truncate" BEFORE TRUNCATE ON "ReportCardAction"
    FOR EACH STATEMENT EXECUTE FUNCTION "report_history_append_only"();
CREATE TRIGGER "ReportRelease_append_only" BEFORE UPDATE OR DELETE ON "ReportRelease"
    FOR EACH ROW EXECUTE FUNCTION "report_history_append_only"();
CREATE TRIGGER "ReportRelease_no_truncate" BEFORE TRUNCATE ON "ReportRelease"
    FOR EACH STATEMENT EXECUTE FUNCTION "report_history_append_only"();

-- Invariant 7: an invalidation names an APPROVAL of the same revision (the CHECK above makes the reference mandatory).
CREATE FUNCTION "report_card_action_refers_check"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW."action" = 'invalidate' AND NOT EXISTS (
        SELECT 1 FROM "ReportCardAction" WHERE "id" = NEW."refersToActionId" AND "action" = 'approve' AND "revisionId" = NEW."revisionId") THEN
        RAISE EXCEPTION 'an invalidate action must refer to an approve action of the same revision' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER "ReportCardAction_refers_check" BEFORE INSERT ON "ReportCardAction"
    FOR EACH ROW EXECUTE FUNCTION "report_card_action_refers_check"();

-- PD-10 storage: what happens to a released report when a source mark sheet is reopened. Default keeps it visible and flagged.
-- Only the stored setting is added here; no behaviour reads it yet. Existing rows take the default (no data is rewritten).
ALTER TABLE "SchoolSettings" ADD COLUMN "reportReopenPolicy" TEXT NOT NULL DEFAULT 'flag_outdated';
ALTER TABLE "SchoolSettings" ADD CONSTRAINT "SchoolSettings_reportReopenPolicy_check" CHECK ("reportReopenPolicy" IN ('flag_outdated', 'withdraw'));
