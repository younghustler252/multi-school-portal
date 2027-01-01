-- R2.4 W2 EXPAND (additive): frozen template and branding snapshots for revisions released after this migration.
-- No backfill (owner decision D4): revisions released earlier keep NULL ids and are rendered with live branding, as before.
-- Rollback (before any snapshot is stamped): drop the two foreign keys, the two triggers and the two tables; restore the previous report_card_revision_guard() from 20261218100000.

CREATE TABLE "ReportTemplateVersion" (
    "id"            TEXT NOT NULL,
    "templateKey"   TEXT NOT NULL,
    "renderVersion" TEXT NOT NULL,
    "config"        JSONB NOT NULL,
    "configHash"    TEXT NOT NULL,
    "createdAt"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ReportTemplateVersion_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ReportTemplateVersion_key_check" CHECK ("templateKey" IN ('classic', 'modern', 'minimal', 'custom_letterhead'))
);
CREATE UNIQUE INDEX "ReportTemplateVersion_identity" ON "ReportTemplateVersion"("templateKey", "renderVersion", "configHash");

CREATE TABLE "ReportBrandingSnapshot" (
    "id"          TEXT NOT NULL,
    "contentHash" TEXT NOT NULL,
    "data"        JSONB NOT NULL,
    "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ReportBrandingSnapshot_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ReportBrandingSnapshot_contentHash_key" ON "ReportBrandingSnapshot"("contentHash");

-- Snapshots are immutable and never deleted: a released revision must render the same way for as long as it exists.
CREATE FUNCTION "report_snapshot_immutable"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION '% rows are immutable: % is not allowed', TG_TABLE_NAME, TG_OP USING ERRCODE = 'restrict_violation';
END $$;
CREATE TRIGGER "ReportTemplateVersion_immutable" BEFORE UPDATE OR DELETE ON "ReportTemplateVersion" FOR EACH ROW EXECUTE FUNCTION "report_snapshot_immutable"();
CREATE TRIGGER "ReportBrandingSnapshot_immutable" BEFORE UPDATE OR DELETE ON "ReportBrandingSnapshot" FOR EACH ROW EXECUTE FUNCTION "report_snapshot_immutable"();

ALTER TABLE "ReportCardRevision" ADD CONSTRAINT "ReportCardRevision_templateVersion_fkey" FOREIGN KEY ("templateVersionId") REFERENCES "ReportTemplateVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ReportCardRevision" ADD CONSTRAINT "ReportCardRevision_brandingSnapshot_fkey" FOREIGN KEY ("brandingSnapshotId") REFERENCES "ReportBrandingSnapshot"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- Either both snapshots or neither, and only a revision that has been released can carry them.
ALTER TABLE "ReportCardRevision" ADD CONSTRAINT "ReportCardRevision_snapshots_together" CHECK (("templateVersionId" IS NULL) = ("brandingSnapshotId" IS NULL));

-- The ONLY change to the revision guard: the approved -> released update may stamp the two snapshot ids, once, from NULL.
-- Everywhere else they stay frozen (including on every later move: superseded, withdrawn).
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

    IF OLD."status" = 'draft' AND moved AND NEW."status" NOT IN ('submitted', 'discarded') THEN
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
       OR (NEW."templateVersionId" IS DISTINCT FROM OLD."templateVersionId" OR NEW."brandingSnapshotId" IS DISTINCT FROM OLD."brandingSnapshotId")
          AND NOT (moved AND OLD."status" = 'approved' AND NEW."status" = 'released' AND OLD."templateVersionId" IS NULL AND OLD."brandingSnapshotId" IS NULL
                   AND NEW."templateVersionId" IS NOT NULL AND NEW."brandingSnapshotId" IS NOT NULL)
       OR NEW."incompleteOverride" IS DISTINCT FROM OLD."incompleteOverride"
       OR NEW."missingSubjects" IS DISTINCT FROM OLD."missingSubjects" OR NEW."amendmentReason" IS DISTINCT FROM OLD."amendmentReason") THEN
        RAISE EXCEPTION 'report card revision % is % and its content cannot change', OLD."id", OLD."status" USING ERRCODE = 'restrict_violation';
    END IF;

    IF moved AND OLD."status" <> 'draft' AND (OLD."status", NEW."status") NOT IN (
        ('submitted', 'under_review'), ('submitted', 'returned'), ('submitted', 'draft'),
        ('under_review', 'returned'), ('under_review', 'approved'),
        ('approved', 'released'), ('approved', 'replaced'), ('approved', 'returned'),
        ('released', 'superseded'), ('released', 'withdrawn')) THEN
        RAISE EXCEPTION 'report card revision %: % -> % is not allowed', OLD."id", OLD."status", NEW."status" USING ERRCODE = 'check_violation';
    END IF;

    -- A revision is released only from approved (the transition list above), and only while an approval is still in force: an approve action of
    -- this revision that no invalidate action refers to. Released content and the stamps of the review are never edited afterwards.
    IF moved AND NEW."status" = 'released' AND NOT EXISTS (
        SELECT 1 FROM "ReportCardAction" a
        WHERE a."revisionId" = OLD."id" AND a."action" = 'approve'
          AND NOT EXISTS (SELECT 1 FROM "ReportCardAction" i WHERE i."action" = 'invalidate' AND i."refersToActionId" = a."id")) THEN
        RAISE EXCEPTION 'report card revision % cannot be released without an effective approval', OLD."id" USING ERRCODE = 'check_violation';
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
