-- R2.4 W3 EXPAND (additive): the issued individual PDF of a released revision, created on FIRST REQUEST (never at release).
-- One document per (revision, kind). Once 'ready' it is write-once: no field changes and the row is never deleted (D5).
-- Rollback (before any document exists): drop the table, its two triggers and the two functions.

CREATE TABLE "ReportDocument" (
    "id"                 TEXT NOT NULL,
    "revisionId"         TEXT NOT NULL,
    "kind"               TEXT NOT NULL DEFAULT 'single',
    "state"              TEXT NOT NULL DEFAULT 'pending',
    "templateVersionId"  TEXT,
    "brandingSnapshotId" TEXT,
    "renderVersion"      TEXT NOT NULL,
    "objectKey"          TEXT,
    "sha256"             TEXT,
    "byteSize"           INTEGER,
    "attempts"           INTEGER NOT NULL DEFAULT 0,
    "lastError"          TEXT,
    "leaseUntil"         TIMESTAMP(3),
    "requestedById"      TEXT,
    "requestedAt"        TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "readyAt"            TIMESTAMP(3),
    "updatedAt"          TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ReportDocument_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ReportDocument_kind_check" CHECK ("kind" IN ('single')),
    CONSTRAINT "ReportDocument_state_check" CHECK ("state" IN ('pending', 'ready', 'failed')),
    CONSTRAINT "ReportDocument_ready_complete" CHECK ("state" <> 'ready' OR ("objectKey" IS NOT NULL AND "sha256" IS NOT NULL AND "byteSize" IS NOT NULL AND "readyAt" IS NOT NULL)),
    CONSTRAINT "ReportDocument_revision_fkey" FOREIGN KEY ("revisionId") REFERENCES "ReportCardRevision"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "ReportDocument_template_fkey" FOREIGN KEY ("templateVersionId") REFERENCES "ReportTemplateVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "ReportDocument_branding_fkey" FOREIGN KEY ("brandingSnapshotId") REFERENCES "ReportBrandingSnapshot"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "ReportDocument_revision_kind_key" ON "ReportDocument"("revisionId", "kind");
CREATE INDEX "ReportDocument_state_idx" ON "ReportDocument"("state", "leaseUntil");

CREATE FUNCTION "report_document_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'report documents are never deleted' USING ERRCODE = 'restrict_violation';
    END IF;
    IF NEW."id" <> OLD."id" OR NEW."revisionId" <> OLD."revisionId" OR NEW."kind" <> OLD."kind" OR NEW."requestedAt" <> OLD."requestedAt"
       OR NEW."templateVersionId" IS DISTINCT FROM OLD."templateVersionId" OR NEW."brandingSnapshotId" IS DISTINCT FROM OLD."brandingSnapshotId"
       OR NEW."renderVersion" <> OLD."renderVersion" THEN
        RAISE EXCEPTION 'the identity of report document % cannot change', OLD."id" USING ERRCODE = 'restrict_violation';
    END IF;
    IF OLD."state" = 'ready' AND (NEW."state" <> 'ready' OR NEW."objectKey" IS DISTINCT FROM OLD."objectKey" OR NEW."sha256" IS DISTINCT FROM OLD."sha256"
       OR NEW."byteSize" IS DISTINCT FROM OLD."byteSize" OR NEW."readyAt" IS DISTINCT FROM OLD."readyAt") THEN
        RAISE EXCEPTION 'report document % is ready and write-once', OLD."id" USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER "ReportDocument_guard" BEFORE UPDATE OR DELETE ON "ReportDocument" FOR EACH ROW EXECUTE FUNCTION "report_document_guard"();
