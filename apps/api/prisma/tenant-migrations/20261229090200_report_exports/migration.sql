-- R2.4 W5 EXPAND (additive): multi-class / school-wide export requests (a ZIP of per-class PDFs plus a manifest).
-- Rows hold status and metadata only, never report content. Artifact bytes live in private storage and are deleted 24 hours
-- after the terminal state (D5); the rows stay as audit metadata.
-- Rollback: drop the two tables.

CREATE TABLE "ReportExport" (
    "id"            TEXT NOT NULL,
    "requestedById" TEXT NOT NULL,
    "termId"        TEXT NOT NULL,
    "state"         TEXT NOT NULL DEFAULT 'queued',
    "scopeAll"      BOOLEAN NOT NULL DEFAULT FALSE,
    "objectKey"     TEXT,
    "sha256"        TEXT,
    "byteSize"      INTEGER,
    "requestedAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "terminalAt"    TIMESTAMP(3),
    "expiresAt"     TIMESTAMP(3),
    "artifactsDeletedAt" TIMESTAMP(3),
    "updatedAt"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ReportExport_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ReportExport_state_check" CHECK ("state" IN ('queued', 'running', 'ready', 'partial', 'failed', 'expired'))
);
CREATE INDEX "ReportExport_state_idx" ON "ReportExport"("state", "expiresAt");

CREATE TABLE "ReportExportItem" (
    "id"        TEXT NOT NULL,
    "exportId"  TEXT NOT NULL,
    "classId"   TEXT NOT NULL,
    "className" TEXT NOT NULL,
    "state"     TEXT NOT NULL DEFAULT 'queued',
    "cardCount" INTEGER NOT NULL DEFAULT 0,
    "attempts"  INTEGER NOT NULL DEFAULT 0,
    "leaseUntil" TIMESTAMP(3),
    "lastError" TEXT,
    "objectKey" TEXT,
    "sha256"    TEXT,
    "byteSize"  INTEGER,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ReportExportItem_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ReportExportItem_state_check" CHECK ("state" IN ('queued', 'running', 'ready', 'failed', 'skipped')),
    CONSTRAINT "ReportExportItem_export_fkey" FOREIGN KEY ("exportId") REFERENCES "ReportExport"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "ReportExportItem_export_class_key" ON "ReportExportItem"("exportId", "classId");
