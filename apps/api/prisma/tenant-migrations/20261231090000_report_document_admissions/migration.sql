-- R2.4 W4 EXPAND (additive): one row per ADMITTED individual-PDF request (a new document, or a failed one asked for again), so the rate window counts both.
-- "ReportDocument"."requestedAt" cannot be moved (report_document_guard), so re-requests need their own record. Ids and times only.
-- Rollback: drop the table.

CREATE TABLE "ReportDocumentAdmission" (
    "id"         TEXT NOT NULL,
    "documentId" TEXT NOT NULL,
    "admittedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ReportDocumentAdmission_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ReportDocumentAdmission_document_fkey" FOREIGN KEY ("documentId") REFERENCES "ReportDocument"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "ReportDocumentAdmission_admittedAt_idx" ON "ReportDocumentAdmission"("admittedAt");
