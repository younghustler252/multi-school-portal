# Report Cards Module

> **Source snapshot:** `refactor/modules`, reviewed 2026-11-06. This guide documents source behavior; no report-card tests, migrations, typecheck, build or runtime requests were executed during this review.
>
> **Corrected 2026-12-11 (R2.1)** against `refactor/modules` at `2ceb3b4`: BRANCH view scope, the `report_cards.publish_incomplete` permission, the test inventory, the generated-client state of REM-014 and the audit path were out of date and are fixed below. The `api` CI job (which runs this module's tests, including the PostgreSQL-backed `class-branch.db.test.ts`) passed on `2ceb3b4`. The proposed revision, approval, template-versioning and release design is in [`../REPORT_CARDS_PHASE0_DESIGN.md`](../REPORT_CARDS_PHASE0_DESIGN.md) (awaiting approval; not implemented).

> **R2.2 Piece 3 (2026-12-13):** card state changes now go through `ReportCardLifecycleService` and `ReportCardReleaseService` over the revision tables (migration `20261213090000` makes `returned` an open status). Generate, remarks, release, withdraw and amend write revisions, actions and pointers and mirror the legacy columns. Publishing a class is all-or-nothing. See [`../REPORT_CARDS_R2_2_PIECE_3_IMPLEMENTATION_NOTE.md`](../REPORT_CARDS_R2_2_PIECE_3_IMPLEMENTATION_NOTE.md).

> **R2.2 Piece 4:** family list, card, preview and PDF now read the released revision (`releasedRevisionId`); new `GET /:id/history` lists released/superseded versions. See [`../REPORT_CARDS_R2_2_PIECE_4_IMPLEMENTATION_NOTE.md`](../REPORT_CARDS_R2_2_PIECE_4_IMPLEMENTATION_NOTE.md).

## Integration into `refactor/modules` (Issue #222)

The Report Cards workstream (R2.1 to R2.4 and the staff-page reconciliation of PR #220) was ported from `feature/report-cards` `bb7cf97e21aacf06634741a3e867b11289126a7f` onto `refactor/modules` `2f18251b0bfb23fc89e62ba9a028efff325ffc69` (merge base `8aa9d7e5f0c9f9f7fe85ed3bf3f42c88ef83ad9f`) on the branch `integration/report-cards-module`. The content was ported as a diff; the feature branch history was not merged.

- **Dependencies:** the target's manifests and remediation stay. The feature branch's own dependency remediation (Issue #170) was not ported, including its Mongoose removal: the target keeps `mongoose`, and removing it is a separate decision. Only the web DOM test dev dependencies and the two versions they need (`lru-cache`, `tough-cookie`) were added to the lockfile.
- **Migrations:** ten tenant migrations are added (`20261211090000` to `20261231090000`), unchanged. The target added no tenant migration since the merge base, so there is no ordering conflict. No public-schema change.
- **Workers:** the report document queue and worker use the job resource registry; the export consumer is `jobs/report-export.runner.ts` and takes part in graceful shutdown.
- **Not done:** no live tenant migration, deployment, export dispatch or production measurement. Known limitations: export maintenance (artifact expiry, re-queueing) runs only when dispatch is enabled, and it walks schools directly rather than through the R0.6 bounded sweep.

## Responsibility and boundaries

The report-cards module builds a term report for one student from the class's published subject mark sheets. It owns:

- Building/rebuilding draft report-card snapshots.
- Combining published subject totals, grades, remarks, subject positions and attendance summaries.
- Overall totals, averages, grade and class position.
- Teacher and principal remarks.
- Draft/published/sent lifecycle and guardian notification dispatch.
- HTML previews, single-card PDFs, whole-class PDFs and private PDF caching.

The grades module remains the source of truth for subject scores and publication. Report cards consume only mark sheets in `published` or `locked` status through the grades repositories. A report-card snapshot is immutable presentation input; PDF rendering uses the snapshot and saved remarks, not live grade rows.

## Runtime composition and route mount

The router is mounted at `/api/v1/report-cards`. The report-card container registers the repository, builder, notifier, renderer, PDF cache, use cases and controller. It depends on audit, grades, notifications, message templates, school, school settings, entitlements and shared storage services. The class-PDF queue is lazy-loaded and the worker resolves a separate job runner.

The school realm route guards require authentication, tenant context and the declared report-card permission. The class PDF feature additionally requires `report_cards.pdf`; the custom letterhead renderer checks `report_cards.letterhead`.

## HTTP endpoints

All paths below are relative to `/api/v1/report-cards`.

| Method | Path | Permission / feature | Behavior |
|---|---|---|---|
| GET | `/` | `report_cards.view` | Paginated cards visible to the caller |
| GET | `/templates` | `report_cards.view` or `school_settings.view` | Template catalog; use case restricts to staff |
| GET | `/template-preview` | `report_cards.view` or `school_settings.view` | Sample HTML preview; use case restricts to staff |
| GET | `/overview` | `report_cards.view` | Class build/publish overview |
| GET | `/class-pdf` | `report_cards.view` + `report_cards.pdf` | Cached PDF or 202 queued job |
| GET | `/class-pdf/status/:jobId` | `report_cards.view` | Queue status: queued, done, failed or unknown |
| POST | `/generate` | `report_cards.generate` | Generate/rebuild draft cards |
| POST | `/publish` | `report_cards.publish` (+ `report_cards.publish_incomplete` when `allowMissing=true`) | Publish a batch of cards and notify guardians |
| POST | `/unpublish` | `report_cards.publish` | Return published/sent cards to draft with a reason |
| GET | `/:id` | `report_cards.view` | Read one card |
| GET | `/:id/preview` | `report_cards.view` | Render one card as HTML data |
| GET | `/:id/pdf` | `report_cards.view` + `report_cards.pdf` | Render/download one PDF |
| PUT | `/:id/remarks` | `report_cards.generate` or `report_cards.principal_remark` | Update teacher and/or principal remark |

Fixed paths are registered before `/:id`. Template previews return JSON containing `html` and `template`; the frontend should display the HTML in a sandboxed iframe using `srcdoc`, rather than navigating the iframe to an authenticated URL.

## DTOs and request constraints

- List pagination defaults to page 1 and limit 20; maximum limit is 100. Filters: `termId`, `classId`, `studentId`, `status` (`draft`, `published`, `sent`). Omitted term uses the current term.
- Overview requires `classId`; `termId` is optional and defaults to current term.
- Generate requires `classId`; optional `termId`; optional `studentIds` must contain 1–200 UUIDs. Omitted IDs means all students on the class list.
- Remarks accepts optional nullable `teacherRemark` and/or `principalRemark`; at least one must be supplied; maximum length is 500. Null/blank clears the field.
- Publish accepts 1–200 card IDs and optional `allowMissing`.
- Unpublish accepts 1–200 card IDs and a reason of 5–500 characters.
- Template query accepts `classic`, `modern`, `minimal`, or `custom_letterhead`.
- Class PDF requires `classId`, optional term/template, and `include=published|all` (default published).
- Job ID is a 16-character lowercase hexadecimal content hash.
- DTO objects reject unknown fields where declared strict.

## Report-card calculation and snapshot semantics

The builder loads a class, term, active/completed enrolments on the class list, all class-subject assignments for that term, and the class-level grading scale. It reads grades only for published/locked sheets.

For each student:

- A published sheet contributes its subject result; an unpublished/missing sheet appears in `missing` and is never treated as zero.
- Subject totals are summed. Average is total divided by subjects with a non-null total, rounded to two decimals.
- The overall grade/remark/pass flag is calculated from the class-level current grading scale and the average.
- Overall position ranks every student on the class list by average; ties share a position. Students with no average are unranked.
- Attendance summary counts marked, present, absent, late and excused records for that term. It is null when no attendance rows are supplied.
- A card snapshot stores version, generation timestamp, a fingerprint of published class-subject sheets, session/term/class/student identity, calculated results and attendance.

A fingerprint contains each published/locked class-subject ID and its `publishedAt` timestamp. A card is stale if a sheet is reopened, republished, or another subject is published after generation. Staff see staleness metadata; families do not.

Generation creates or rebuilds draft cards. Rebuilding an editable card preserves its remarks. Published cards are skipped. A request can target selected students, but overall rank is still computed against the entire class list.

## Card lifecycle, remarks and publication

The active lifecycle is:

`draft → published → sent`

The `generated` status remains in the type/policy as a legacy editable status. Publishing/unpublishing rules treat it as editable where appropriate.

- Only draft/generated cards are editable or regenerable.
- Teacher remarks require the class teacher or an administrator with `report_cards.generate`.
- Principal remarks require `report_cards.principal_remark`.
- Publishing requires `report_cards.publish`, a non-stale snapshot, at least one scored subject, and no missing subjects unless `allowMissing=true`, which additionally needs the separate sensitive permission `report_cards.publish_incomplete` (ALL, staff). Without it the request is refused (403); without the flag such cards are reported as `blocked`. Every override is audited (`incompleteOverride` and the missing subjects per card). The administrator role template holds both permissions.
- **Review permissions (R2.3 piece 2).** `report_cards.review` (claim, approve, return) and `report_cards.review_manage` (reassign a review) are school-realm, staff-only, ALL-only and sensitive. Default holders: the Principal template and the School Admin (holds everything). Branch Principals, teachers, bursars and families do not hold them. `review_manage` is never implied by `review`. Both are enforced at ALL scope only: a grant at any other scope grants nothing. They are enforced by the review service (default-deny); the HTTP routes arrive in piece 3. Rollout to existing schools: [`REPORT_CARDS_R2_3_PIECE_1_IMPLEMENTATION_NOTE.md`](REPORT_CARDS_R2_3_PIECE_1_IMPLEMENTATION_NOTE.md) (piece 2 section).
- Publishing updates each eligible card individually; one card's failure does not stop other cards in the batch. The response reports per-card outcomes.
- After publication, the card is visible to students and linked guardians.
- Guardian notifications are dispatched using the school's `report_card.ready` message template and the channel policy/plan. Idempotency keys include card ID, publication timestamp, guardian ID and channel.
- Successful notification dispatch marks the card `sent`. Notification failure does not undo publication; the response includes `notifyError`.
- Unpublishing returns published/sent cards to draft, clears publication metadata and stores the reason. A later publication is a new notification event.

The `allowMissing` bypass is an explicit request flag gated by `report_cards.publish_incomplete` (decision of 2026-11-20, REM-012).

## Authorization and visibility

| Permission | Declared scopes/personas | Effective behavior |
|---|---|---|
| `report_cards.view` | ALL, BRANCH, ASSIGNED, OWN; staff, student, guardian | ALL sees all; BRANCH staff sees cards of classes whose `branchId` is in their branch scope; ASSIGNED staff sees cards for classes they lead; OWN student/guardian sees only published/sent own/linked-child cards |
| `report_cards.generate` | ALL, ASSIGNED; staff | ALL or the class teacher may generate and write teacher remarks |
| `report_cards.principal_remark` | ALL; staff | Writes principal remark |
| `report_cards.publish` | ALL; staff; sensitive | Publishes or unpublishes cards |
| `report_cards.publish_incomplete` | ALL; staff; sensitive | Together with `report_cards.publish`, allows `allowMissing=true` |

BRANCH applies to viewing only (`cardsViewWhere`, `mayViewClass` in `services/report-card-scope.ts`); a class's own branch decides and an unknown branch fails closed. Unsupported scope/persona combinations resolve to no records. Students and guardians do not receive draft cards, stale metadata or staff capability flags. The class overview is staff-only in the use case and requires ALL, BRANCH (the class's branch) or the class teacher. Whole-class PDF generation is also restricted to staff with the same class visibility.

The individual PDF/preview endpoints use the same card visibility predicate as the card detail. Families always use the school's configured template; only staff can request a different template. The template catalog and sample preview use cases explicitly reject family access.

## PDF rendering, cache and background jobs

- Single-card PDF rendering uses the frozen snapshot and current saved remarks.
- HTML rendering uses a fixed template catalog. Custom letterhead requires an uploaded letterhead and the `report_cards.letterhead` feature. If a saved default becomes unavailable after a plan downgrade, the renderer falls back to classic; explicitly requesting the unavailable template returns a clear error.
- The renderer allows only the configured Supabase storage hostname for image loading.
- PDF files are cached in private storage under school/term/card or class paths. The content hash includes renderer version, template, rendered data and school/settings updated timestamps.
- A single-card PDF cache miss renders synchronously; identical concurrent renders are deduplicated within the process.
- A whole-class PDF cache miss queues a BullMQ job and returns HTTP 202 with a job ID. The worker re-queries the cards in tenant context and writes the PDF to the cache. The client polls the status endpoint, then repeats the original class-PDF request to receive the cache hit.
- `include=published` is the default for class PDFs. `include=all` includes cards with content, including drafts with a DRAFT watermark.
- Old cache versions in a folder are evicted best-effort. Cache upload failures are non-fatal and rendering still returns the generated PDF.

## Persistence and migration

Tenant model: `ReportCard`, related to Student, Term and optionally Class. The report-card migration `20261105090000_report_cards` adds `classId`, JSONB `snapshot`, generator/publisher identity and publication/unpublish metadata. Existing published/sent cards without snapshots are returned to draft; records are retained for regeneration rather than deleted. The class foreign key uses SET NULL so deleting a class does not delete historical cards.

The repository currently uses a hand-typed `CardTable` adapter for columns introduced by that migration. The committed generated tenant client (`src/generated/tenant/index.d.ts`) now carries those columns, so the adapter is no longer needed for compilation, but it still declares its own types with `Record<string, unknown>` arguments and is not checked against the generated delegate (REM-014). This is a maintainability and schema-drift watch item, not proof of a runtime defect.

## Rollout: revisions backfill (R2.2 piece 2)

Code: `apps/api/src/modules/report-cards/migration/report-card-backfill.ts`; operator script `apps/api/scripts/report-card-backfill.ts` (`npm run report-cards:backfill -- --schema <tenant_schema> --inventory | --apply | --reconcile`). The DB tests call a shared guard (`assertSafeDatabase` in `tests/helpers/test-database.ts`, via `connectSafeTestDatabase`) that refuses any database whose name does not contain `test` before a connection, schema or migration is attempted. The script handles exactly one school per run and refuses a schema where `20261211090000_report_card_revisions` is not recorded as applied. There is deliberately no all-schools mode.

### Sequence (expand, backfill, switch, contract)

1. **Expand** (`20261211090000_report_card_revisions`): additive only; no existing row changes. Applied per tenant by the existing runner.
2. **Inventory** (read-only, per tenant): `--inventory`. Review B3, `invalid` and the anomaly counts before step 3.
3. **Backfill**: `--apply`. One transaction per term; each inserts revision 1 and sets the pointers together (the deferred pointer triggers are checked at COMMIT). Safe to re-run.
4. **Reconcile**: `--reconcile` (exit code 1 on any failed check). Must be clean before the application switch.
5. **Switch** (a later piece, a separate release): use cases read and write revisions and dual-write the legacy columns, so the application can be rolled back.
6. **Contract**: a separate, later, separately controlled migration. Never combined with steps 1-3.

### Classification

| Class | Condition (cards with no revision yet) | Result |
|---|---|---|
| B1 | valid snapshot, status `published`/`sent`, `unpublishReason` NULL | revision 1 `released`, `origin='backfill'`, `releasedRevisionId` set |
| B2 | valid snapshot, status `draft`/`generated`, `unpublishReason` NULL | revision 1 `draft`, `openRevisionId` set |
| B4 | `unpublishReason` not null, **whatever the status and whatever the snapshot** (checked first) | with a usable snapshot: revision 1 `draft` with the latest snapshot, `openRevisionId` set, no release stamps; the earlier released content was overwritten at unpublish time and is NOT recreated. With a missing or malformed snapshot: nothing is inserted, the card is untouched, and it is listed in `unclassified` as `b4_snapshot_missing` / `b4_snapshot_invalid` (`b4Unusable`) for remediation |
| B3 | `unpublishReason` NULL and `snapshot` NULL or JSON null | no revision, no pointer, row untouched; listed in the inventory |
| invalid | `unpublishReason` NULL and snapshot present but not `{fingerprint: array, result: object}` | no revision, no pointer, row untouched; listed in `unclassified` |

A valid snapshot is the object shape `snapshotOf` accepts. A card that already has any revision is never touched (`alreadyHaveRevisions`).

Copied: snapshot, fingerprint (as `sourceFingerprint`), remarks, figures, `generatedById` as `createdById`, `generatedAt` (else the card's `createdAt`) as `createdAt`. Left NULL: `releasedAt`/`releasedById` when the card has no `publishedAt`/`publishedById`, `releaseId`, `contentHash`, `templateVersionId`, `brandingSnapshotId`, all submission/approval/supersession/withdrawal stamps. No `ReportCardAction` and no `ReportRelease` rows are written. Pointers are only set while NULL.

Not safely classifiable (reported, never guessed): published/sent card with no snapshot (`published_without_snapshot`), malformed snapshot (`snapshot_invalid`), B4 with no usable snapshot (`b4_snapshot_missing`, `b4_snapshot_invalid`). `publishedWithUnpublishReason` counts every published/sent B4, whatever its snapshot. Reconciliation fails every published/sent B4, including one with a missing or malformed snapshot and including one that has a released pointer; an unusable B4 draft stays informational (`reconcile.b4Unusable`). Anomalies still backfilled and counted: published/sent card with `unpublishReason` (B4: backfilled as a draft, so it has no released revision and reconciliation fails until it is resolved; `publishedWithUnpublishReason`), published card with no `publishedAt` or `publishedById` (released with empty stamps), draft card carrying publication stamps (stamps ignored).

### Deviations from the design

- Design 6.2 suggested `releasedAt = publishedAt` falling back to `updatedAt`, and a backfilled template/branding version. Decision for R2.2: no fallback, no fabricated date; template and branding stay NULL with no link until R2.4. A released backfilled revision without `releasedAt` is expected for legacy rows missing `publishedAt`.
- B4 is not given a released revision: prior release history is lost, not reconstructed.

### Operational checks and rollback

- Run `--inventory` before and `--reconcile` after each tenant. Reconcile checks: every published/sent card must be resolved (`published_without_released_revision`): it fails for B3, invalid-snapshot and B4 (`unpublishReason` set) cards even if a released revision and `releasedRevisionId` exist, because a pointer never overrides the B4 rule, and for any card without a valid released revision; each must be remediated, e.g. regenerated and republished or returned to draft, then re-run); no valid-snapshot card without a revision or pointer; released revisions equal published/sent backfilled cards; open revisions equal draft/generated backfilled cards; no unpointed released/open revision; no invented provenance; no submit/approve/release/claim action on a backfilled revision (a pre-switch check; it is expected to fail after the lifecycle ships). `contentDrift` counts cards whose legacy snapshot differs from revision 1 (informational).
- A failed term rolls back fully; completed terms stay; re-run to continue (`BackfillFailedError` names the term).
- Rollback before the switch: revisions are append-only and guarded, so do not delete them. Stop the rollout; the legacy columns are untouched and remain authoritative, and the new pointers are ignored by the current application. Dropping the expand objects (see the migration header) is only possible while no revision exists, i.e. before step 3 on that tenant.
- Concurrent publishing: each batch locks the term's candidate card rows (`FOR UPDATE`). Run inside a maintenance window per tenant anyway; the source-writer locks are a later piece.

### B3 remediation

B3 draft cards stay inventoried (`inventory.b3Draft`; `reconcile.b3Remaining`/`b3DraftRemaining`, informational, never failing) until remediated. They have no content to preserve: regenerating the class/term produces a snapshot (and, after the switch, a revision 1). Decide per school (PD-8) whether to regenerate, hide or delete the empty rows. B3 or invalid cards in status published/sent need a human: they are visible nowhere reliable; regenerate and republish, or return them to draft.

### Tenant-safety limitation (R0.2)

The fail-closed tenant migration gate is a mandatory dependency and is NOT proven in this repository. `scripts/apply-migration-to-existing-schools.ts` catches a per-school failure, logs it, attempts `ROLLBACK` (which may itself throw) and always ends with `process.exit(0)`, so a failed or partial rollout is not detectable from its exit status. Until R0.2 lands and is verified: do not run the expand or the backfill across live tenants; apply to one tenant at a time, confirm `_tenant_migrations_applied` contains the migration, run `--inventory`, `--apply`, `--reconcile` and keep the output. No live multi-tenant run was performed for this piece. `prisma validate` could not run in the authoring environment (schema-engine download blocked), so CI must run it.

## Tests and verification status

Test source inspected:

- `apps/api/tests/report-cards/policy.test.ts`
- `apps/api/tests/report-cards/generate.test.ts`
- `apps/api/tests/report-cards/publish.test.ts`
- `apps/api/tests/report-cards/read-scope.test.ts`
- `apps/api/tests/report-cards/render.test.ts`
- `apps/api/tests/report-cards/helpers.ts`
- `apps/api/tests/report-cards/class-branch.db.test.ts` (real repository on PostgreSQL: class lookup and overview under BRANCH scope)
- `apps/api/tests/contracts/parity.test.ts` (DTO parity with `packages/contracts`, not routing)

The suite covers calculation, average/ranking, missing subjects, stale fingerprints, visibility scopes (including BRANCH), generation, remarks, publishing/unpublishing, the `publish_incomplete` override and its audit, notification failure, templates, PDF caching and class-PDF queue behavior. Apart from `class-branch.db.test.ts`, the tests use policy tests and in-memory fake repositories/queue/cache. No report-card database migration test or HTTP router test exists.

**Verification status (2026-12-11):** the `api` CI job, which runs this suite against PostgreSQL, passed on `2ceb3b4`. Still not exercised: migration execution on a populated schema, PDF provider/storage calls, worker processing against Redis, or live HTTP requests.

## Open implementation and verification items

1. **Cross-school class-PDF job ID collision risk:** the queue uses a global BullMQ queue and the job ID is the content hash. The hash covers rendered data/template/branding version but not school ID or tenant schema; the storage folder is school-specific. Two schools with identical render payloads can therefore produce the same job ID. If one job is already queued/completed and retained, the second school's enqueue may deduplicate against the first job while its own cache remains empty. Include tenant identity in the queue job ID (while keeping the PDF content hash for cache addressing) and add a two-school collision test.
2. **Publication can race with grade-sheet changes:** the use case checks the current fingerprint, then updates cards to published without locking the relevant sheets or rechecking the fingerprint in the same transaction. A sheet could be reopened/republished after the fingerprint check and before the card update. Confirm whether the product requires strict snapshot consistency; if so, recheck/lock sheet publication state transactionally before publishing.
3. **Class-PDF status is keyed only by a content hash:** the status use case checks the shared queue by job ID and does not bind the poll to school/class ownership. It returns only a four-state status, not file contents, but cross-tenant job-existence disclosure and job-ID scoping should be reviewed.
4. **`allowMissing` override — resolved (REM-012, 2026-11-20).** Gated by the separate sensitive permission `report_cards.publish_incomplete`, audited with the missing subjects, and tested in `publish.test.ts`.
5. **No report-card HTTP tests or DB migration tests.** One PostgreSQL-backed test exists (`class-branch.db.test.ts`); add router-level coverage and populated-schema migration coverage (REM-013).
6. **CardTable uses hand-written delegate types.** The generated client already has the columns; replace the adapter with generated delegate types (REM-014).
7. **Audit calls are made outside the write transaction.** `AuditService.log` writes to the tenant audit outbox only when called inside a tenant transaction (REM-077). Generation, remark updates and publish/unpublish call it after their writes, so they use the best-effort public-log path. Move the calls inside the transactions when these use cases are reworked (R2.2).
8. **Run the full report-card policy/use-case/render tests, typecheck and build** and verify the class-PDF worker with a disposable Redis/storage environment.

## Source paths reviewed

- `apps/api/src/modules/report-cards/routes/report-card.routes.ts`
- `apps/api/src/modules/report-cards/controllers/report-card.controller.ts`
- `apps/api/src/modules/report-cards/dtos/report-card.dto.ts`
- `apps/api/src/modules/report-cards/domain/`
- `apps/api/src/modules/report-cards/report-cards.permissions.ts`
- `apps/api/src/modules/report-cards/report-cards.container.ts`
- `apps/api/src/modules/report-cards/usecases/`
- `apps/api/src/modules/report-cards/services/`
- `apps/api/src/modules/report-cards/repositories/`
- `apps/api/src/modules/grades/repositories/grade.repository.impl.ts`
- `apps/api/src/routes/index.ts`
- `apps/api/prisma/tenant.prisma`
- `apps/api/prisma/tenant-migrations/20261105090000_report_cards/migration.sql`
- `apps/api/src/infrastructure/jobs/queues/class-pdf.queue.ts`
- `apps/api/tests/report-cards/`
- `apps/api/src/modules/audit/services/audit.service.ts` and `apps/api/src/generated/tenant/index.d.ts` (2026-12-11 correction)

## Integration into refactor/modules (#222, PR #223)
Source `feature/report-cards` `bb7cf97e21aacf06634741a3e867b11289126a7f`, base `refactor/modules` `2f18251b0bfb23fc89e62ba9a028efff325ffc69`, merge base `8aa9d7e5f0c9f9f7fe85ed3bf3f42c88ef83ad9f`.
Ported as content, not history. Conflict decisions, migration analysis, test evidence and rollout notes are in the PR description.
