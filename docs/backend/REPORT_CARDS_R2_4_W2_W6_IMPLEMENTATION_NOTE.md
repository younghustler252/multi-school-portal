# Report Cards R2.4 W2–W6: consolidated implementation note (PR #209)

Status: implemented on `feature/report-cards-r2.4-w1-web-view` (PR #209, open against `feature/report-cards`, not merged) as the owner-directed single batch. Run evidence (commands and results, local and CI) is in the PR description. Decisions followed: Issue #177 owner decisions and `REPORT_CARDS_R2_4_DISCOVERY.md` section 12.

Family withdrawal (clarification, owner-approved on Issue #177): withdrawing a card's family visibility hides the whole card from family access, including history and superseded revisions. Revisions and audit records are retained and staff history still works. This is not open for further confirmation.

## Schema (tenant migrations, additive, hand-written SQL)
- `20261229090000_report_snapshots`: `ReportTemplateVersion`, `ReportBrandingSnapshot` (immutable, hashed, deduplicated); FKs from `ReportCardRevision.templateVersionId/brandingSnapshotId`; the revision guard allows one NULL-to-value stamp, only on the `approved -> released` move.
- `20261229090100_report_documents`: `ReportDocument` (one per revision and kind, `pending/ready/failed`, ready is write-once, never deleted, enforced by trigger).
- `20261229090200_report_exports`: `ReportExport`, `ReportExportItem` (metadata only).
- `20261229090300_report_template_assignments`: `ReportTemplateAssignment` (branch/level/class, optional term; the school default stays in school settings).
Rollback: drop the new tables and restore the previous `report_card_revision_guard()` body. No legacy backfill (D4). The live tenant migration gate (R0.2) is still unproven and live migration was not run.

## W2 frozen look
`ReleaseSnapshotService` captures the resolved template (class > level > branch > school; a term-specific assignment beats an unrestricted one) and the branding inside the release transaction. Views, previews, individual PDFs and class PDFs read the revision's own snapshot. A later settings or assignment change affects only later releases and amendments. Class PDFs build one section per distinct look. Limitation: a custom letterhead cannot be mixed with other looks in one class PDF; such a class is refused (`MixedLetterheadError`).

## W3 individual PDF
Nothing is generated at release. `POST /report-cards/:id/document` creates the document on the first permitted request (200 ready, 202 pending); `GET /:id/document` gives `not_requested|pending|ready|failed`; `GET /:id/document/download` serves the hash-verified stored bytes. `GET /:id/pdf` answers 202 while pending. All need `report_cards.view` and the `report_cards.pdf` feature; the web view never does. A separate `report-card-document` queue, claim-by-lease in the database, bounded attempts, bounded sweep. The web flow (request, poll, download) is in `report-pdf-flow.ts`.

## W4 controls and telemetry
`report-pdf-controls.ts`: every bound is an environment variable with no built-in value (`REPORT_DOCUMENT_*`, `REPORT_CLASS_MAX_CARDS`, `REPORT_EXPORT_*`). Outside production unset means unlimited. In production `server.ts` and `worker.ts` refuse to start unless every bound is set and consistent, and dispatch also needs `REPORT_EXPORT_DISPATCH_PRODUCTION_AUTHORIZED=true`. Over-limit requests get 429/413 before anything is created. Metrics (`report-pdf-metrics.ts`) use allow-listed labels only; no ids, names or content.

## W5 exports
`POST /report-cards/exports` (classIds or `all`), `GET /:id`, `GET /:id/download` (short-lived signed URL, at most 15 minutes), `POST /:id/retry` (failed classes only). Permission `report_cards.export` (ALL or BRANCH, sensitive, in no default role template; a School Admin holds it through blanket access). Authorization (key, requester, class scope) is re-checked on create, poll, retry and download, with identical 404s. Each class is rendered separately; the ZIP holds one PDF per class plus `manifest.json` (ids, class names, counts, states, hashes; no report content). Partial exports are labelled in status, manifest and file name. Artifacts are deleted 24 hours after the terminal state; rows remain as audit metadata. Work goes through per-school FIFO lanes with atomic round-robin in one Lua script (`export-dispatcher.ts`), with a per-school in-flight limit from `REPORT_EXPORT_MAX_ACTIVE_PER_SCHOOL`. **Dispatch is off by default** (`REPORT_EXPORT_DISPATCH_ENABLED`); while off, creating an export answers 503 and no export worker starts.

## W6 assignments
`GET/PUT/DELETE /report-cards/template-assignments` need `report_cards.templates.manage` (ALL, sensitive, not in role templates). Targets and the template key are validated and changes are audited. Settings page: a panel under the template picker. The resolver already runs at release (W2).

## Rollout notes
New permission keys are registered only. Granting them to roles is a separate, dry-run-first step.

## Limitations and blocked items
- `tenant.prisma` and the committed Prisma client were not changed because `prisma generate` cannot run in this sandbox; new tables are reached with parameterised raw SQL. Declaring the models and regenerating is a follow-up that CI's generated-client check will require.
- Dispatch gate: the S3 acceptance measurements (production-like volumes, real Redis and Chromium outages, storage faults) were not performed; no staging or production access. No numeric production limit was chosen.
- Branch scope has an API but no picker in the settings panel (class and level only).
- No export UI in the web app yet (API only).
- `next build` could not run locally (font fetch is blocked by the proxy); CI covers it.
