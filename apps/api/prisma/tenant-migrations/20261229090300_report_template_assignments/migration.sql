-- R2.4 W6 EXPAND (additive): which built-in template a class, level, branch or the whole school uses (D3).
-- Most specific wins: class > level > branch > school. An optional term restricts an assignment to one term and beats an unrestricted one at the same level of specificity.
-- The template is resolved and frozen at RELEASE; changing an assignment later never changes a released revision.
-- Rollback: drop the table.

CREATE TABLE "ReportTemplateAssignment" (
    "id"           TEXT NOT NULL,
    "scopeType"    TEXT NOT NULL,
    "scopeId"      TEXT NOT NULL DEFAULT '',
    "termId"       TEXT NOT NULL DEFAULT '',
    "templateKey"  TEXT NOT NULL,
    "createdById"  TEXT,
    "createdAt"    TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt"    TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ReportTemplateAssignment_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ReportTemplateAssignment_scope_check" CHECK ("scopeType" IN ('branch', 'level', 'class')),
    CONSTRAINT "ReportTemplateAssignment_key_check" CHECK ("templateKey" IN ('classic', 'modern', 'minimal', 'custom_letterhead')),
    CONSTRAINT "ReportTemplateAssignment_scopeId_check" CHECK ("scopeId" <> '')
);
CREATE UNIQUE INDEX "ReportTemplateAssignment_scope_key" ON "ReportTemplateAssignment"("scopeType", "scopeId", "termId");
