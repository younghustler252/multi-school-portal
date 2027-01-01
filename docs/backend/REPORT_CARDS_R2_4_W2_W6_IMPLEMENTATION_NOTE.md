# Report Cards R2.4 W2–W6: consolidated implementation note (PR #209)

Status: implemented on `feature/report-cards-r2.4-w1-web-view` (PR #209, open against `feature/report-cards`, not merged) as the owner-directed single batch. Run evidence (commands, results and head SHA) is in the PR description. Decisions followed: Issue #177 owner decisions and `REPORT_CARDS_R2_4_DISCOVERY.md` section 12.

Family withdrawal (clarification, owner-approved on Issue #177): withdrawing a card's family visibility hides the whole card from family access, including history and superseded revisions. Revisions and audit records are retained and staff history still works. This is not open for further confirmation.

## Schema (tenant migrations, additive, hand-written SQL)
- `20261229090000_report_snapshots`: `ReportTemplateVersion`, `ReportBrandingSnapshot` (immutable, hashed, deduplicated); FKs from `ReportCardRevision.templateVersionId/brandingSnapshotId`; the revision guard allows one NULL-to-value stamp, only on the `approved -> released` move.
- `20261229090100_report_documents`: `ReportDocument` (one per revision and kind, `pending/ready/failed`, ready is write-once, never deleted, enforced by trigger).
- `20261229090200_report_exports`: `ReportExport`, `ReportExportItem` (metadata only).
- `20261229090300_report_template_assignments`: `ReportTemplateAssignment` (branch/level/class, optional term; the school default stays in school settings).
- `20261231090000_report_document_admissions`: `ReportDocumentAdmission` (document id and time, one per admitted request). The rate window counts these; `ReportDocument.requestedAt` cannot move, so it could not count re-requests. Rows are not pruned.
Rollback: drop the new tables and restore the previous `report_card_revision_guard()` body. No legacy backfill (D4). The live tenant migration gate (R0.2) is still unproven and live migration was not run.

## W2 frozen look
`ReleaseSnapshotService` captures the resolved template (class > level > branch > school; a term-specific assignment beats an unrestricted one) and the branding inside the release transaction. Views, previews, individual PDFs and class PDFs read the revision's own snapshot. A later settings or assignment change affects only later releases and amendments. Class PDFs build one section per distinct look. Limitation: a custom letterhead cannot be mixed with other looks in one class PDF; such a class is refused (`MixedLetterheadError`).

**Renderer version.** A release stores the renderer version with its frozen look, and previews, individual and class PDFs, cache keys and `ReportDocument.renderVersion` all use it (`infrastructure/pdf/render-versions.ts`). To change what is printed, register a new version; never edit a registered one (`render-versions.test.ts` pins each version's output and fails CI). An unregistered version is refused (`REPORT_RENDER_VERSION_UNSUPPORTED`), never printed with another. A class PDF spanning two versions is refused (`REPORT_PDF_MIXED_LAYOUTS`); this cannot happen while only version 1 exists. **Not covered:** the Chromium version and the page options in `browser.service`. Issued individual documents are stored bytes and are unaffected.

The class-PDF job's `template` is an override for the worker: when frozen looks are involved it is sent only if the caller asked for a template.

## W3 individual PDF
Nothing is generated at release. `POST /report-cards/:id/document` creates the document on the first permitted request (200 ready, 202 pending); `GET /:id/document` gives `not_requested|pending|ready|failed`; `GET /:id/document/download` serves the hash-verified stored bytes. `GET /:id/pdf` answers 202 while pending. All need `report_cards.view` and the `report_cards.pdf` feature; the web view never does. A separate `report-card-document` queue, claim-by-lease in the database, bounded attempts, bounded sweep. The web flow (request, poll, download) is in `report-pdf-flow.ts`.

**Revision.** All three document endpoints take an optional `?revision=n` (a released or superseded revision of that card); without it they use the current one. They resolve it with the same tenant, class and family-withdrawal rules as the view endpoint, so a withdrawn or out-of-scope card, or an unknown revision, is the same not-found. The web viewer sends the number of the revision on screen.

**Lease fencing.** The claim's attempt number is its token. Renewing, releasing, failing and marking ready all require that attempt and a lease that has not lapsed, even if nobody has reclaimed. A running render renews its lease every third of the window, at most six times, after which it counts as hung. Each attempt writes its own object (`<document>-a<attempt>.pdf`); one that loses removes its own object, counts no outcome and asks for no retry. The document stays pending for the sweep if nobody else finished it.

**Read-back.** The SHA-256 of the bytes read back from storage must equal that of the rendered bytes before the document is marked ready.

## W4 controls and telemetry
`report-pdf-controls.ts`: every bound is an environment variable with no built-in value (`REPORT_DOCUMENT_*`, `REPORT_CLASS_MAX_CARDS`, `REPORT_EXPORT_*`). Outside production unset means unlimited. In production `server.ts` and `worker.ts` refuse to start unless every bound is set and consistent, and dispatch also needs `REPORT_EXPORT_DISPATCH_PRODUCTION_AUTHORIZED=true`. Over-limit requests get 429/413 before anything is created. Counting and writing happen under one per-school advisory lock (`admission-lock.ts`): document create and re-queue, document claim (active cap), export create and export retry (a retried export takes a queued slot again). Metrics (`report-pdf-metrics.ts`) use allow-listed labels only; no ids, names or content.

## W5 exports
`POST /report-cards/exports` (classIds or `all`), `GET /:id`, `GET /:id/download` (short-lived signed URL, at most 15 minutes), `POST /:id/retry` (failed classes only). Permission `report_cards.export` (ALL or BRANCH, sensitive, in no default role template; a School Admin holds it through blanket access). Authorization (key, requester, class scope) is re-checked on create, poll, retry and download, with identical 404s. Each class is rendered separately; the ZIP holds one PDF per class plus `manifest.json` (ids, class names, counts, states, hashes; no report content). Partial exports are labelled in status, manifest and file name. `REPORT_CLASS_MAX_CARDS` applies to each exported class: a larger class is not rendered and fails with reason `class_too_large` (retryable, listed in the manifest). An export where every class is skipped (nothing published) is `ready` with a ZIP holding only the manifest; one where nothing rendered and something failed is `failed` with no artifact. Artifacts are deleted 24 hours after the terminal state; rows remain as audit metadata. Work goes through per-school FIFO lanes with atomic round-robin in one Lua script (`export-dispatcher.ts`), with a per-school in-flight limit from `REPORT_EXPORT_MAX_ACTIVE_PER_SCHOOL`. **Dispatch is off by default** (`REPORT_EXPORT_DISPATCH_ENABLED`); while off, creating an export answers 503 and no export worker starts.

**Staff screen.** School report cards page, "Export ZIP" (only with `report_cards.export`): term, chosen classes or whole school (school-wide scope only), per-class progress, retry of failed classes, download. Branch-scoped staff are offered their branches' classes. The last export id is remembered per user in the browser; there is no endpoint listing past exports. Listing terms needs `sessions.view` (without it the current term is exported) and listing classes needs `classes.view` (without it only a school-wide export can be chosen).

## W6 assignments
`GET/PUT/DELETE /report-cards/template-assignments` need `report_cards.templates.manage` (ALL, sensitive, not in role templates). Targets and the template key are validated and changes are audited. Settings page: a panel under the template picker, for a branch (schools with several), level or class, for every term or one term; stored assignments show their scope and term. The resolver already runs at release (W2).

## Rollout notes
New permission keys are registered only. Granting them to roles is a separate, dry-run-first step.

## Export finalisation and recovery

Finalisation (building and storing the ZIP, then settling the row) can be repeated safely. A failure before settlement leaves the export live; the maintenance sweep finds live exports with no queued or running class and finalises them again, so recovery also works after a restart. One export that keeps failing is moved to the back of that queue and does not block the others (metric `report_pdf_jobs{kind=export,outcome=deferred}` and Sentry).

- The ZIP name (`export-<generation>.zip`) is derived from the class results it was built from (item ids, states, attempt counts, hashes). Finalisers working from different results never write the same object.
- Settlement runs under the per-school export lock, the same lock as retry, and only if those results still stand. A superseded or stale ZIP is deleted (best effort).
- An unreadable class PDF that the store still lists is treated as an outage and retried later. One that is no longer listed is rendered again, or fails (`render_failed`) once `REPORT_EXPORT_MAX_ITEM_ATTEMPTS` is used up. A class PDF whose bytes do not match the recorded hash still fails the export, as before.
- Expiry deletes every file in the export's storage folder, not only the ones the rows name.

**Lease fencing.** The item's attempt number is its claim token. Each attempt writes its own PDF (`<item>-a<attempt>.pdf`) and completion is accepted only from the current attempt. A worker that was replaced records nothing, does not finalise and removes its PDF. The dispatcher's in-flight slot is fenced the same way: each hand-out gets its own token, and an acknowledgement releases only that token's slot.

Recovery runs in the export worker's maintenance loop, so it only runs where dispatch is enabled.

## Limitations and blocked items
- The new tables are not declared in `tenant.prisma`; they are reached with parameterised raw SQL. CI's generated-client check passes as it is. Declaring the models is an optional follow-up.
- Dispatch gate: the S3 acceptance measurements (production-like volumes, real Redis and Chromium outages, storage faults) were not performed; no staging or production access. No numeric production limit was chosen.
- The export screen and the assignment controls are covered by component tests only. Neither was exercised in a running app against a live API, storage or Chromium.
- A worker that dies between writing an object and recording it leaves an unreferenced PDF in storage. It is never served, and nothing sweeps individual-document objects.
- The Chromium version and page options are not frozen with a release (see Renderer version).
- With dispatch off, creating an export from the screen shows "not switched on yet".
- Existing school schemas need the new tenant migrations applied before this code runs against them.

## Integration status (2027-01-01)
R2.3 (lifecycle and Report Desk), R2.4 W1–W6 and the legacy staff page reconciliation are on the integration line. Still open before production: no real Supabase storage, browser walkthrough, staging or production validation; production-like Redis/Chromium/storage fault and volume measurements (export dispatch stays disabled, no numeric limits approved); R0.2 before any live tenant migration; retention for admission-history rows (not pruned); Chromium version and page options are not frozen with a release; mixed custom-letterhead class exports are refused.
