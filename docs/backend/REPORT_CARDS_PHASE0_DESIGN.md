# Report Cards — Phase 0 Product Decisions and Technical Design (R2.1)

| | |
|---|---|
| Work package | **R2.1 — Approve Phase 0 design** (roadmap PR #98, `docs/audit/06-independent-review-and-roadmap.md`, section 4 Phase 2) |
| Status | **Proposed — awaiting project-lead approval.** Nothing in this document is approved until the decisions in section 12 are recorded. |
| Baseline | `refactor/modules` at `2ceb3b4` (merge of PR #104). The `api` CI job passed on this commit (Actions run 48599169239), which runs the report-card suite including `class-branch.db.test.ts` against PostgreSQL. |
| Scope | Documentation and architecture only. No application code, Prisma schema, migration or test changes. |
| Roadmap authority | PR #98 remains the single roadmap and execution order. This document does not add, reorder or re-scope roadmap items; it supplies the R2.1 acceptance material (decisions, workflow, permission matrix, data model proposal, migration/backfill plan). |
| Does not do | Implement R2.2, R2.3 or R2.4; repeat branch stabilisation; change `main`. |

**Evidence conventions used below**

- **Implemented** — present in source on the baseline and covered by a test in `apps/api/tests/report-cards/` (CI-green on `2ceb3b4`).
- **Implemented (untested)** — present in source; no test asserts it.
- **Partial** — part of the requirement exists; the gap is named.
- **Missing** — no source exists.
- **Doc outdated** — existing documentation contradicts the source (corrected in this PR where noted).
- **Runtime-unverified** — depends on Redis, storage, the PDF browser, the worker process or a populated tenant schema, none of which the CI suite exercises for this module.

**Requirement source.** The product proposal (`multi_school_portal_report_cards_proposal(1).docx`, "Report Cards & Academic Reporting System") is not in the repository or in the attached project library available to this session. Requirements are taken from the proposal comparison in PR #98 section 3, which quotes it. **Verification requirement VR-1:** the project lead confirms that section 3 of PR #98 represents the proposal faithfully, or attaches the proposal to this PR for cross-checking.

---

## 1. Current-state implementation matrix

All paths are under `apps/api/` unless stated.

### 1.1 Data and calculation

| Capability | Status | Evidence |
|---|---|---|
| One card per student per term | Implemented | `prisma/tenant.prisma` `model ReportCard` `@@unique([studentId, termId])` |
| Cards built only from `published`/`locked` mark sheets | Implemented | `services/sheet-visibility.ts` → `grades/domain/sheet.policy.ts#isVisibleToFamilies`; `report-card-builder.service.ts#loadClass`; test `generate.test.ts` "locked sheets count as published…" |
| Unpublished subject listed as missing, never 0 | Implemented | `domain/report-card.policy.ts#buildClassResults`; `policy.test.ts` |
| Total, average (2 dp), overall grade from class-level scale | Implemented | `buildClassResults`; overall grade uses `gradesSheetsRepository.bandsFor(level)` (current scale at generation time) |
| Class position across the whole class list, ties shared | Implemented | `rankPositions` via `buildClassResults`; `policy.test.ts`, `generate.test.ts` |
| Attendance summary | Implemented | `summariseAttendance`; `repositories/report-cards.repository.ts#attendanceByStudent` |
| Frozen JSONB snapshot (`SNAPSHOT_VERSION = 1`) | Implemented | `CardSnapshot`; `report-card-builder.service.ts#snapshotFor`; migration `20261105090000_report_cards` |
| Source fingerprint and staleness | Implemented | `fingerprintOf`, `staleness`; `policy.test.ts`, `publish.test.ts` "STALE" |
| Snapshot survives later sheet/scale changes | Implemented | `render.test.ts` "the print data comes only from the frozen snapshot" |
| Weighted assessments / rounding policy / exempt or pending subjects | Partial | Components and max scores come from `AssessmentScheme` (sheet `components`), absence counts 0 (`sumKind`). No weighting beyond max scores, no exempt/incomplete state, rounding fixed at 2 dp. Decision PD-7. |
| Required report sections (remarks, attendance, etc.) | Missing | Remarks and attendance are optional; `publishBlockers` checks only scored/missing subjects. Decision PD-6. |

### 1.2 Lifecycle and workflow

| Capability | Status | Evidence |
|---|---|---|
| States `draft → published → sent`; `generated` legacy | Implemented | `CARD_STATUSES`, `nextCardStatus`; enum `ReportCardStatus`; `policy.test.ts` |
| Generate / rebuild drafts, keep remarks, skip published | Implemented | `usecases/generate-report-cards.usecase.ts`; `generate.test.ts` |
| Teacher and principal remarks on drafts only | Implemented | `usecases/update-remarks.usecase.ts`; `publish.test.ts` "remarks…" |
| Publish with per-card outcomes, stale block, empty block | Implemented | `usecases/publish-report-cards.usecases.ts`; `publish.test.ts` |
| Missing-subject override (`allowMissing`) needs `report_cards.publish_incomplete`, audited | Implemented (REM-012 resolved 2026-11-20) | `PublishReportCardsUseCase.execute` (lines 26–28), audit `incompleteOverride`; `publish.test.ts` last two tests |
| Unpublish with reason → draft | Implemented | `UnpublishReportCardsUseCase`; `publish.test.ts` |
| Report-level review / approval separate from publication | **Missing** | No submit/approve/return state on `ReportCard`. Mark-sheet approval exists only per subject (`grades/domain/sheet.policy.ts`). |
| Return with reason / resubmission / review queue | **Missing** | — |
| Immutable revisions; amendment creates a new revision | **Missing** | Unpublish clears `publishedAt`/`publishedById` and returns the **same row** to draft; regeneration then overwrites `snapshot` (`generate-report-cards.usecase.ts` line 53). Previously released content is lost. |
| Publication atomic with sheet state (REM-010) | **Missing** | Fingerprint read (line 44) and status update (line 50) in `publish-report-cards.usecases.ts` are separate statements; sheet transitions lock with `FOR UPDATE` (`grades/services/sheet-writer.ts#lockSheet`) but publication takes no lock. |
| Effect of a sheet reopen on a released card | Partial | Card stays released and visible to families; staff see `stale` only. No invalidation or amendment prompt. Decision PD-10. |
| Scheduled release | Missing | Manual only. Decision PD-2. |
| Ready-for-publication stage / class readiness summary | Partial | `ClassOverviewUseCase` returns counts (`noCard`, `draft`, `published`, `stale`) and subject publication counts; no persisted readiness state. |
| Release batch record | Missing | A publish request is recorded only as one audit event (`report_cards.published`, first 100 ids). |

### 1.3 Templates and documents

| Capability | Status | Evidence |
|---|---|---|
| Four built-in templates (classic, modern, minimal, custom_letterhead) | Implemented | `src/infrastructure/pdf/report-card.html.ts` `TEMPLATE_CATALOG`; `render.test.ts` |
| School default template, letterhead upload, plan gates | Implemented | `SchoolSettings.reportCardTemplate`, `reportCardLetterheadUrl`; features `report_cards.pdf`, `report_cards.letterhead` (`foundation/features.registry.ts`) |
| HTML preview / staff template override / families fixed template | Implemented | `ReportCardPreviewUseCase`, `requestedFor`; `render.test.ts` |
| Output escaping, image host allow-list | Implemented | `render.test.ts` first two tests; container `allowedImageHosts` |
| Template versioning / historical template retained per card | **Missing** | Renderer resolves the school's **current** template and **current** branding at every render (`report-card-renderer.service.ts#context`, `#resolve`). |
| Branding snapshot | **Missing** | Logo, stamp, signature and letterhead reuse the same storage paths; only `updatedAt` changes (`pdf-cache.service.ts` header). The bytes behind a URL change in place. |
| Template assignment by class/level/branch/period | Missing | One school-wide setting. |
| Managed template editor | Missing | Templates are code. Drag-and-drop designer is a roadmap non-goal (PR #98 §10.5). |
| Single-card PDF, content-hash cache | Implemented; storage runtime-unverified | `PdfCacheService`, `render.test.ts` cache test (fake store) |
| Issued PDF retained as a record | **Missing** | Cache evicts older files in the same folder on every write (`writeAndEvict`/`evictOld`). The cache is not an archive. |
| Whole-class PDF via BullMQ queue | Implemented; runtime-unverified | `ClassPdfUseCase`, `class-pdf.queue.ts`, `class-pdf.worker.ts`; `render.test.ts` uses a fake queue |
| Class-PDF job id tenant-namespaced (REM-009) | **Missing** | Job id = 16-hex content hash (`report-card-render.usecases.ts` line 117); hash inputs exclude `schoolId`/`tenantSchema` (`pdfHash`) |
| Class-PDF status bound to tenant/class (REM-011) | **Missing** | `ClassPdfStatusUseCase` receives only `jobId` and queries the shared queue |
| Legacy `pdfUrl`, `emailSentAt`, `smsSentAt` columns | Unused | No reader or writer in `src/` outside generated client and `card-table.ts` typing. Content of existing rows unknown — VR-3. |

### 1.4 Access, notification and family

| Capability | Status | Evidence |
|---|---|---|
| View scopes ALL / BRANCH / ASSIGNED / OWN | Implemented | `services/report-card-scope.ts#cardsViewWhere`, `#mayViewClass`; `read-scope.test.ts`; `class-branch.db.test.ts` (real DB) |
| Families see only `published`/`sent` cards of self / linked children | Implemented | `cardsViewWhere` OWN branch; `read-scope.test.ts` |
| Families get no stale flag or staff abilities | Implemented | `GetReportCardUseCase`; `read-scope.test.ts` |
| Guardian notification on publish (template `report_card.ready`, channel policy, idempotency key) | Implemented | `services/report-card-notifier.service.ts`; `publish.test.ts` notifier tests |
| `sent` meaning | Partial | Set when at least one message was **built** for a card, not when it was delivered (`notifyPublished` → `told`). |
| Student notification | Missing | Only guardians are targeted. |
| Notification on withdrawal or amendment | Missing | — |
| Family history of prior released versions | Missing | Only one row per term; no revisions. |
| Frontend family contract | Doc/contract drift | `apps/web/src/features/report-cards/services/report-card.api.ts` calls `/report-cards/me`, `/report-cards/my-children`, `POST /report-cards`, `/bulk`, `/bulk-status/:id`, `PUT /report-cards/:id`, `/:id/send` — none exist in `routes/report-card.routes.ts`. Owned by R1.1, not changed here. |

### 1.5 Audit, persistence and verification

| Capability | Status | Evidence |
|---|---|---|
| Audit events for generate, remarks, publish, unpublish | Implemented | Each use case calls `auditService.log` |
| Audit atomic with the change | Partial | `AuditService.log` writes to the tenant outbox only when called inside a tenant transaction (REM-077 fix). All report-card calls are made **after** the transaction / statement, so they take the best-effort public-log path that reports and swallows failures. |
| Persistence adapter typed by hand (REM-014) | Partial | Generated client now carries `classId`, `snapshot`, `generatedById`, `publishedAt`, `publishedById`, `unpublishReason` (`src/generated/tenant/index.d.ts`, `$ReportCardPayload`), but `repositories/card-table.ts` still declares a hand-written `CardTable` with `Record<string, unknown>` arguments. |
| DB-backed test | Partial | `class-branch.db.test.ts` covers the real class lookup under BRANCH scope only. |
| Migration test on populated schema (REM-013) | Missing | — |
| HTTP route tests (REM-013) | Missing | `tests/contracts/parity.test.ts` checks DTO parity, not routing/middleware. |

---

## 2. Proposed end-to-end lifecycle

### 2.1 Core idea

Split today's single mutable row into:

- **Report card (slot)** — the existing `ReportCard` row: one per student per term, stable id, holds pointers.
- **Revision** — an immutable-once-frozen version of the card's content (snapshot, remarks, template version, branding snapshot, computed figures). Every change after release creates a new revision. Families only ever see revisions that were released.

### 2.2 Revision states

```mermaid
stateDiagram-v2
    [*] --> draft : generate / open amendment
    draft --> draft : rebuild from sheets, edit remarks
    draft --> in_review : submit (only if review step enabled, PD-1)
    in_review --> draft : return with reason
    in_review --> approved : approve (all required steps)
    draft --> approved : (review step disabled: implicit, at release)
    approved --> draft : content invalidated (sheet change, PD-10) or recalled
    approved --> released : release (manual or scheduled, PD-2)
    released --> superseded : a later revision of the same card is released
    released --> withdrawn : withdraw with reason (no replacement)
    draft --> discarded : amendment abandoned
    superseded --> [*]
    withdrawn --> [*]
```

Rules:

1. Content (snapshot, remarks, figures, template version, branding snapshot) is mutable **only in `draft`**. Submitting freezes it and computes `contentHash`.
2. Returning a revision from `in_review` reopens the **same** revision (it was never released, so there is no history obligation), and marks earlier review actions as invalidated. The review history itself is never deleted.
3. `released`, `superseded` and `withdrawn` are terminal for content. A released revision is never updated except for the status transition to `superseded`/`withdrawn` and its timestamps.
4. Each card has at most one open (draft/in_review/approved) revision and at most one `released` revision at a time.
5. An amendment opens revision *n+1* as a copy of the released revision *n*; revision *n* stays visible to families until *n+1* is released (decision PD-9 may instead require withdrawing *n* first).
6. Today's `unpublish` becomes **withdraw**: the released revision moves to `withdrawn` with a reason; it is not returned to draft. If the school wants to fix and re-issue, it opens an amendment.

### 2.3 Card-level (derived) status for lists and dashboards

| Derived status | Condition |
|---|---|
| `not_generated` | no revision |
| `draft` / `in_review` / `approved` | latest open revision state, no released revision |
| `released` | released revision exists, no open revision |
| `amendment_in_progress` | released revision exists **and** an open revision exists |
| `withdrawn` | latest revision withdrawn, nothing released |

Delivery (`sent`) stops being a card state; it becomes notification records per release (section 9).

### 2.4 End-to-end flow

```mermaid
flowchart LR
    A[Mark sheets: enter → submit → approve → publish/lock<br/>grades module, unchanged] --> B[Generate drafts<br/>class teacher / admin]
    B --> C[Remarks<br/>teacher + principal]
    C --> D{Review step<br/>enabled? PD-1}
    D -- yes --> E[Submit → Review desk<br/>approve or return] --> F
    D -- no --> F[Readiness check<br/>section 8]
    F --> G[Release batch<br/>manual v1, PD-2]
    G --> H[Issued document stored<br/>section 6]
    G --> I[Notify families<br/>section 9]
    H --> J[Family history<br/>released + superseded]
    J --> K{Correction needed?}
    K -- yes --> L[Open amendment → revision n+1 draft] --> C
    K -- withdraw --> M[Withdraw with reason]
```

---

## 3. Role and permission matrix

### 3.1 Existing permissions (source: `report-cards.permissions.ts`, `foundation/role-templates.registry.ts`)

| Permission | Scopes | School Admin | Principal | Branch Principal | Teacher | Student | Guardian |
|---|---|---|---|---|---|---|---|
| `report_cards.view` | ALL, BRANCH, ASSIGNED, OWN | all (grantsAll) | ALL | — (not in template) | ASSIGNED | OWN | OWN |
| `report_cards.generate` | ALL, ASSIGNED | all | ALL | — | ASSIGNED | — | — |
| `report_cards.principal_remark` | ALL | all | ALL | — | — | — | — |
| `report_cards.publish` (sensitive) | ALL | all | ALL | — | — | — | — |
| `report_cards.publish_incomplete` (sensitive) | ALL | all | ALL | — | — | — | — |
| Related: `grades.approve`, `grades.publish` | ALL | all | ALL | — | — | — | — |
| Related: `grades.reopen` (sensitive) | ALL | all | — | — | — | — | — |

Observations from source: ASSIGNED for report cards means **class teacher** (`leadsClass`), not subject teacher. BRANCH applies only to viewing; generate/publish have no BRANCH scope, so a branch principal cannot run report cards for their branch today.

### 3.2 Proposed capability → permission mapping

Names are **provisional technical proposals**; which roles receive them is product decision PD-1/PD-3/PD-12. No role assignment below is approved.

| Capability | Permission (existing / proposed) | Scopes proposed | Notes |
|---|---|---|---|
| View cards and history | `report_cards.view` (existing) | ALL, BRANCH, ASSIGNED, OWN | OWN reads released revisions only |
| Generate / rebuild draft, teacher remark | `report_cards.generate` (existing) | ALL, ASSIGNED (+ BRANCH if PD-12) | |
| Principal remark | `report_cards.principal_remark` (existing) | ALL (+ BRANCH if PD-12) | |
| Submit for review | covered by `report_cards.generate` | as generate | only when review enabled |
| Approve / return | `report_cards.review` (**proposed**) | ALL (+ BRANCH if PD-12) | Separation of duties PD-4 |
| Release | `report_cards.publish` (existing, renamed in UI "release") | ALL (+ BRANCH if PD-12) | |
| Release with missing subjects | `report_cards.publish_incomplete` (existing) | ALL | REM-012 decision retained |
| Release a partial class | `report_cards.publish_partial_class` (**proposed, only if PD-3 chooses a permission**) | ALL | |
| Open amendment on released card | `report_cards.amend` (**proposed**, sensitive) | ALL | Could reuse `publish`; PD-9 |
| Withdraw released card | `report_cards.publish` (existing) or `report_cards.withdraw` (**proposed**) | ALL | PD-9 |
| Manage templates and assignments | `report_cards.templates.manage` (**proposed**) or existing `school_settings.manage` | ALL | Today the template choice is a school setting |

Rollout implication: any new key must be added to role templates **and** to existing schools' custom roles (the REM-012 resolution shows custom roles need explicit grants). The migration of permissions is part of R2.3, not R2.2.

---

## 4. Approval and correction workflow

### 4.1 Before release

| Step | Actor (subject to PD-1) | Server rules |
|---|---|---|
| Generate | class teacher (ASSIGNED) or ALL | as today; creates/rebuilds the open draft revision; never touches released revisions |
| Remarks | teacher / principal | draft only |
| Submit | generate holder | readiness checks R1–R3 (section 8) must pass; freezes content; records `submit` action with `contentHash` |
| Approve | review holder | revision must be `in_review` and `contentHash` unchanged; records `approve`; multi-step if PD-1 = configurable |
| Return | review holder | reason required (min length as for unpublish today: 5); revision → `draft`; earlier approve actions marked invalidated |
| Recall | submitter | optional: pull back own submission before review (PD-5) |

**Approval invalidation:** an approval is bound to the `contentHash` it approved. Any content change requires a return to draft, which invalidates it. A mark-sheet change that makes the source fingerprint differ moves an `approved` revision back to `draft` at release time (release re-checks the fingerprint transactionally — section 8.3), so an approval of stale content can never be released.

**Separation of duties (PD-4):** whether the person who generated/edited may approve their own revision. Recommended default: allowed, but recorded; enforce separation only if the school enables it.

### 4.2 After release (correction)

| Situation | Action | Result |
|---|---|---|
| Error found in a released card | open amendment (reason required) | revision *n+1* draft copied from *n*; *n* stays visible (PD-9) |
| Source mark sheet reopened and republished | staff see "source changed" on the card; amendment is opened manually or automatically (PD-10) | released revision unchanged until *n+1* is released |
| Card must be hidden immediately | withdraw (reason required) | *n* → `withdrawn`; families no longer see it; history retained |
| Amendment released | release *n+1* | *n* → `superseded`; families see *n+1* as current and *n* in history (PD-11 on labelling) |
| Amendment abandoned | discard | *n+1* → `discarded`; *n* unaffected |

Every transition writes a review/history action (actor, reason, from/to status, revision ids, content hashes) **inside the same transaction** as the state change, using the audit outbox (REM-077) by calling `auditService.log` within the transaction.

---

## 5. Immutable revision architecture and proposed database relationships

> Proposal for R2.2. **No schema is changed by this PR.** Names are indicative.

### 5.1 Entities

(`SchoolClass` in the diagram is the existing `Class` model; Mermaid reserves the word.)

```mermaid
erDiagram
    ReportCard ||--o{ ReportCardRevision : has
    ReportCard |o--o| ReportCardRevision : "releasedRevisionId"
    ReportCard |o--o| ReportCardRevision : "openRevisionId"
    ReportCardRevision ||--o{ ReportCardAction : "history"
    ReportCardRevision }o--|| ReportTemplateVersion : "rendered with"
    ReportCardRevision }o--|| ReportBrandingSnapshot : "branded with"
    ReportCardRevision ||--o{ ReportDocument : "issued as"
    ReportRelease ||--o{ ReportCardRevision : "released in"
    ReportTemplate ||--o{ ReportTemplateVersion : versions
    ReportTemplate ||--o{ ReportTemplateAssignment : "assigned by"
    ReportCard }o--|| SchoolClass : "classId"
    SchoolClass ||--o{ ReportPdfJob : "class PDF jobs"
```

| Table | Key columns | Mutability |
|---|---|---|
| `ReportCard` (existing, becomes slot) | `id`, `studentId`, `termId`, `classId`, **`releasedRevisionId`** (nullable FK), **`openRevisionId`** (nullable FK); legacy columns kept until the contract step | pointers change; identity stable |
| `ReportCardRevision` (new) | `id`, `reportCardId` FK, `revisionNumber` (unique with `reportCardId`), `status` (`draft, in_review, approved, released, superseded, withdrawn, discarded`), `basedOnRevisionId`, `snapshot` JSONB (carries `snapshot.version`), `sourceFingerprint`, `teacherRemark`, `principalRemark`, `totalScore`, `averageScore`, `position`, `totalStudents`, `templateVersionId`, `brandingSnapshotId`, `contentHash`, `incompleteOverride`, `missingSubjects` JSONB, `amendmentReason`, `withdrawReason`, `releaseId`, `createdById/At`, `submittedById/At`, `approvedById/At`, `releasedById/At`, `supersededAt`, `withdrawnById/At`, `origin` (`generated`, `amendment`, `backfill`) | content columns writable only while `draft` |
| `ReportCardAction` (new, append-only) | `id`, `revisionId`, `action` (`generate, rebuild, remark, submit, return, approve, recall, release, withdraw, amend_open, discard, supersede`), `step`, `actorId`, `reason`, `fromStatus`, `toStatus`, `contentHash`, `invalidatedAt`, `createdAt` | insert only |
| `ReportRelease` (new) | `id`, `classId`, `termId`, `mode` (`manual`, `scheduled`), `scheduledFor`, `policy` (`all_required`, `partial_cards`, `partial_class`), `readiness` JSONB summary, `actorId`, `createdAt` | insert only |
| `ReportTemplate` / `ReportTemplateVersion` / `ReportTemplateAssignment` (new) | section 7 | versions immutable |
| `ReportBrandingSnapshot` (new) | `id`, `hash` unique, `schoolName`, `motto`, `address`, colours, immutable asset references (logo, stamp, signature, letterhead + offsets), `createdAt` | immutable, content-addressed |
| `ReportDocument` (new) | `id`, `revisionId`, `kind` (`single`), `storagePath` (archive path, not the cache folder), `sha256`, `byteSize`, `renderVersion`, `templateVersionId`, `brandingSnapshotId`, `origin` (`release`, `backfill`), `createdAt` | immutable |
| `ReportPdfJob` (new, R2.4) | `id` uuid, `classId`, `termId`, `template`, `include`, `contentHash`, `status`, `requestedById`, `createdAt`, `finishedAt`, `error` | worker updates status |

### 5.2 Invariants (to be enforced and tested in R2.2)

1. At most one `released` and at most one open revision per card — enforced by partial unique indexes (`WHERE status = 'released'`, `WHERE status IN ('draft','in_review','approved')`).
2. Content columns of a non-draft revision cannot change — enforced in the repository **and** by a database trigger (TD-2) so no code path, script or future module can mutate released history.
3. `ReportCard.releasedRevisionId` points to a revision of the same card whose status is `released`.
4. Family reads go through `releasedRevisionId` (current) and revisions with status in (`released`, `superseded`) (history). Draft, in-review, approved, withdrawn and discarded revisions are never returned to OWN scope.
5. Notification idempotency keys use the revision id, not a timestamp.
6. Release, supersede and the `ReportCard` pointer update happen in one transaction.
7. Revision status uses a new enum or text + CHECK constraint; the existing `ReportCardStatus` enum is not extended (TD-3).

### 5.3 How current behaviour maps

| Today | After R2.2 |
|---|---|
| `generate` overwrites `ReportCard.snapshot` | writes the open draft revision; released revisions untouched |
| `PUT /:id/remarks` | edits the open draft revision |
| `publish` sets `status=published` | release: open revision → `released`, previous released → `superseded`, pointer updated, release record created |
| `unpublish` → `draft`, clears publication fields | withdraw: released → `withdrawn`; history kept; re-issue via amendment |
| `sent` status | notification records per release |
| `GET /:id` returns the row | returns slot + current released revision (families) or open + released (staff); new history endpoint (R2.2 API design) |

API compatibility (TD-4): keep current routes during transition, mapping `publish`/`unpublish` to release/withdraw, so the frontend reconciliation (R1.1 / Stage B) is done once after R2.2–R2.4 land, as PR #98 §5 order 8 requires.

---

## 6. Historical record / PDF preservation and migration strategy

### 6.1 What history exists today

| Data | Preserved today? | Source |
|---|---|---|
| Snapshot of a currently published card | Yes, on the row | `ReportCard.snapshot` |
| Snapshot of a card that was published, unpublished and regenerated | **No** — overwritten | `generate-report-cards.usecase.ts` line 53 |
| Who published and when, after an unpublish | **No** on the row (cleared); partially in audit (`report_cards.published` event lists up to 100 ids) | `UnpublishReportCardsUseCase` |
| Template and branding used for a printed card | **No** — every render uses current settings | `report-card-renderer.service.ts#context` |
| Issued PDF bytes | **No** — cache files are evicted on rewrite and are not authoritative | `pdf-cache.service.ts#evictOld` |
| Legacy (pre-`20261105090000`) published cards | Already returned to `draft` by that migration; rows retained without snapshot; legacy `pdfUrl`/`emailSentAt`/`smsSentAt` columns may hold data | migration SQL; VR-3 |

Consequence: history lost before R2.2 ships **cannot be reconstructed** from the database. Only audit logs can show that it existed. This should be stated to schools if any have already issued cards (VR-2).

### 6.2 Backfill classification (one pass per tenant)

| Class | Condition | Backfill |
|---|---|---|
| B1 Released | `snapshot` valid and `status IN ('published','sent')` | revision 1, `status=released`, `origin=backfill`, `releasedAt = publishedAt` (fallback `updatedAt`, flagged), `releasedById = publishedById`, remarks/figures copied, `ReportCard.releasedRevisionId` set |
| B2 Draft | `snapshot` valid and `status IN ('draft','generated')` | revision 1, `status=draft`, `ReportCard.openRevisionId` set |
| B3 Legacy empty | `snapshot` null (any status) | no revision; slot left as-is; reported in inventory (PD-8 decides whether to keep, hide or delete) |
| B4 Previously unpublished | `unpublishReason` not null | treated as B2 (content is the latest draft); the lost released content is reported, not invented |

Template and branding for B1: the version actually used is unknown. Options (PD-8):

- **(a) Recommended default:** create a `ReportTemplateVersion` and `ReportBrandingSnapshot` from the school's settings at migration time, marked `provenance = backfilled`, and do **not** generate an issued PDF; render on demand from the backfilled versions. Cheap, honest about provenance; a school whose branding changed since issuing will see new branding on old cards.
- **(b)** Additionally render and archive an issued PDF for every B1 card at migration time. Freezes appearance from the migration date; costs browser time and storage proportional to released cards (depends on PD-5 volumes); must run as a bounded job, not inside the SQL migration (depends on R0.6/R0.7).
- **(c)** Adopt cached PDFs from `schools/{schoolId}/report-cards/{termId}/single/{cardId}/` where present. **Not recommended** as the sole source: cache content reflects the last render (possibly a staff template override, `?template=`) and branding at that time, and may be missing.

### 6.3 Migration sequence (expand → backfill → switch → contract)

1. **Inventory (read-only, before any schema work).** Per tenant: counts by `status`, `snapshot IS NULL`, `unpublishReason IS NOT NULL`, `pdfUrl IS NOT NULL`, `emailSentAt/smsSentAt IS NOT NULL`, max cards per class/term, total JSONB size. Output reviewed with the lead (VR-2, VR-3).
2. **Expand migration** (additive only): new tables, nullable pointer columns on `ReportCard`, indexes, trigger. No data change. Safe to roll back by dropping new objects.
3. **Backfill** per tenant, idempotent: `INSERT … SELECT` keyed on `(reportCardId, revisionNumber=1)` with `ON CONFLICT DO NOTHING`; pointer updates guarded by `IS NULL`. Run in batches (by `termId`) to bound lock time and JSONB copy cost. Post-checks: B1 count = released revisions; B2 count = open revisions; no card with both pointers null where `snapshot` is valid.
4. **Switch reads/writes** (application release): use cases read/write revisions. During one release, also keep writing legacy columns (dual-write) so a rollback of application code is possible.
5. **Contract** (separate, later migration after verification): stop dual-write; legacy columns (`snapshot`, `status`, publication fields, unused `pdfUrl`/`emailSentAt`/`smsSentAt`) dropped or retained read-only per PD-8. Never in the same release as step 2.

### 6.4 Migration risks

| Risk | Mitigation |
|---|---|
| Per-tenant runner does not fail closed (R0.2 open) | Run expand/backfill only after R0.2 proof, or with manual per-tenant verification; backfill is idempotent so a retry is safe |
| Partial completion across tenants | Pointers nullable; application code tolerates "no revision yet" by lazily backfilling a single card in a transaction (TD-5) or refusing with a clear error until backfill completes |
| Long locks / large JSONB copies | Batch by term; no `ALTER TYPE` on `ReportCardStatus`; new tables only |
| PostgreSQL enum changes in transactions | New status type or text + CHECK (TD-3) |
| Wrong provenance presented as fact | `origin`/`provenance` columns; UI labels backfilled records |
| Concurrent publishing during backfill | Run in a maintenance window per tenant or take `FOR UPDATE` on the card row during each batch |
| Rollback after switch | Dual-write period; contract step separate |
| Data already lost (unpublished/regenerated) | Documented, not reconstructed (section 6.1) |

---

## 7. Template versioning and assignment design

### 7.1 Constraint from today's architecture

Templates are TypeScript/HTML in `src/infrastructure/pdf/report-card.html.ts`, and a single `RENDER_VERSION` constant (`pdf-cache.service.ts`) is bumped when output changes. A stored "template version" therefore cannot by itself reproduce an old layout unless the old renderer code is still callable. Two mechanisms are needed together:

1. **Template version record** — what was chosen: base template key, configuration (sections shown, labels, colours where configurable), `renderVersion` at freeze time.
2. **Issued document** — the PDF bytes stored when a revision is released (`ReportDocument`). This is the record of truth for "what the family received". Re-rendering from the version record is for previews and lost-file recovery.

Recommended default (TD-6): store the issued PDF at release (single-card), and keep renderer code paths addressable by `renderVersion` only for the current and previous major version. Decision PD-13 on storage cost/retention.

### 7.2 Entities

- `ReportTemplate`: `id`, `key` (built-in `classic|modern|minimal|custom_letterhead` or school-defined name), `baseTemplate`, `status` (`active`, `archived`), `createdById`.
- `ReportTemplateVersion`: `id`, `templateId`, `versionNumber`, `config` JSONB (validated schema; no arbitrary HTML — roadmap non-goal), `renderVersion`, `createdById/At`, `publishedAt`. Immutable after `publishedAt`.
- `ReportTemplateAssignment`: `id`, `templateId` (resolves to latest published version at **freeze** time), target (`school` | `branch` | `level` | `class`), `targetId`, `sessionId`/`termId` (nullable = open-ended), `effectiveFrom`, `createdById/At`.

### 7.3 Resolution and freezing

- Resolution order (proposed, PD-14): `class` → `level` → `branch` → `school` default, restricted to the revision's term; ties are a validation error at assignment time.
- The resolved `templateVersionId` and a `brandingSnapshotId` are written to the revision while it is `draft` and **frozen at submit** (or at release if review is disabled).
- Changing an assignment or editing a template creates a new version and affects only drafts that have not been frozen.
- Staff `?template=` preview override stays a preview-only feature; it never changes the frozen version.
- Plan downgrade (letterhead no longer allowed): today a saved letterhead default quietly falls back to classic. For released revisions the issued PDF is already stored; for drafts the resolver falls back and records `fellBack` on the revision.

### 7.4 Branding snapshot

Branding assets currently live at reused paths, so a stored URL does not pin the image. At freeze, copy (or reference by content hash) logo, stamp, signature and letterhead into an immutable, content-addressed path, e.g. `schools/{schoolId}/report-cards/assets/{sha256}`, and store those paths plus colours/name/motto/address in `ReportBrandingSnapshot` (deduplicated by hash). This also removes the `updatedAt` proxy from the cache key for released revisions.

---

## 8. Publication readiness and partial-release policy

### 8.1 Readiness checks (per revision)

| # | Check | Today | Proposed |
|---|---|---|---|
| R1 | At least one scored subject | `publishBlockers` | keep |
| R2 | All class subjects published/locked | `publishBlockers` unless override | keep; override per PD-3 |
| R3 | Not stale vs current published sheets | publish use case | keep, but check **inside** the release transaction (8.3) |
| R4 | Approved (all required steps) | — | when review enabled (PD-1) |
| R5 | Required sections present (teacher remark, principal remark, attendance…) | — | per PD-6 |
| R6 | Template/branding resolvable | renderer fallback | freeze must succeed |
| R7 | Student still on class list for the term | generation only | recheck at release (withdrawn/transferred students) |

Class readiness summary (for the review desk/overview): counts per derived status, per failing check, and subject publication progress. The current `ClassOverviewUseCase` counts are the starting point.

### 8.2 Partial release — two distinct dimensions

| Dimension | Today | Options for PD-3 |
|---|---|---|
| **Partial card** (card released with missing subjects) | allowed per action with `allowMissing` + `report_cards.publish_incomplete`, audited (REM-012 decision 2026-11-20) | (a) keep as is — **recommended default**, already decided; (b) additionally require a persisted school policy flag; (c) disallow |
| **Partial class** (some students released, others not) | implicitly allowed: `publish` accepts any list of card ids | (a) allow with `report_cards.publish` (current behaviour); (b) allow only with a separate permission; (c) require all eligible cards in the class unless an explicit reason is given; (d) disallow |

Recommended default for partial class: keep current behaviour (a) but record it on the `ReportRelease` (`policy`, and the list of cards not released with their failing checks), so the choice is visible and auditable without inventing a new rule. The lead decides whether stricter control is wanted.

### 8.3 Transactional release (closes REM-010 when implemented)

Within one tenant transaction per class/term batch:

1. `SELECT … FROM "ResultSheet" rs JOIN "ClassSubject" cs … WHERE cs."classId" = $1 AND cs."termId" = $2 FOR SHARE` — conflicts with the `FOR UPDATE` that every sheet transition already takes (`lockSheet`), so a reopen/publish cannot interleave.
2. Recompute the current fingerprint from the locked rows; reject revisions whose `sourceFingerprint` differs (`stale`).
3. Lock the card rows (`FOR UPDATE`), re-check revision status and readiness.
4. Update revision statuses, supersede previous released revisions, update `ReportCard` pointers, insert `ReportRelease` and `ReportCardAction` rows, `auditService.log` (outbox).
5. Commit; then enqueue issued-PDF rendering and notifications (outside the transaction, idempotent by revision id).

Batch size and lock duration must fit the connection/lock budget (R0.5). With up to 200 cards per request (`MAX_CARDS_PER_REQUEST`) the transaction does only row updates; rendering is never inside it.

### 8.4 Release modes

- **Manual** (v1 default, existing behaviour).
- **Scheduled** (PD-2): a `ReportRelease` with `scheduledFor`; at the due time a job re-runs 8.3 (readiness is rechecked, not assumed). Depends on R0.6 (bounded, idempotent per-school jobs) and R0.7 (reliable scheduler start). Roadmap marks scheduled release out of the first slice unless approved.

---

## 9. Notification and family-access behaviour

### 9.1 Notifications

| Event | Today | Proposed (channels per PD-15) |
|---|---|---|
| Release (first) | guardians via `report_card.ready`, channel policy (`IN_APP`, `EMAIL`, `SMS`), key `report_card:{cardId}:{publishedAt}:{guardianId}:{channel}` | same template; key `report_card:{revisionId}:{guardianId}:{channel}` |
| Release of an amendment | would re-send `report_card.ready` (new `publishedAt`) | separate template key (proposed `report_card.amended`) or none — PD-15 |
| Withdrawal | none | none or notify — PD-15 |
| Student recipients | none | PD-15 |

- Dispatch moves after commit and becomes retryable per release (it is already non-fatal today). The release response returns counts of messages created/duplicate and any dispatch error, as now.
- `sent` card status is retired; per-release delivery summary comes from notification records. The legacy `emailSentAt`/`smsSentAt` columns are not reused.

### 9.2 Family access

| Rule | Today | Proposed |
|---|---|---|
| Who | student OWN; guardian via `StudentGuardian` link | unchanged |
| What | rows with `status IN (published, sent)` | current = `releasedRevisionId`; history = revisions in (`released`, `superseded`) — roadmap R2.2 acceptance requires prior released versions to be viewable |
| Superseded labelling | n/a | "Amended on {date}" with the current version first (PD-11 confirms wording and whether the amendment reason is shown to families) |
| Withdrawn | hidden (back to draft) | hidden; whether families see "withdrawn" placeholder is PD-11 |
| PDF | rendered on request with current template/branding | issued `ReportDocument` for that revision; fall back to render from frozen versions if the file is missing (logged) |
| Template override | refused for families | unchanged |
| Guardian unlinked / student left school | access follows the current link; student login rules follow user/graduation modules | unchanged; confirm with PD-16 whether graduated/withdrawn students keep history access |

Frontend family endpoints (`/report-cards/me`, `/my-children`) do not exist in the API; R1.1/Stage B decides the final contract after R2.2 adds history endpoints.

---

## 10. Remediation items REM-009 to REM-014

| Item | State on `2ceb3b4` | Design response | Implemented in |
|---|---|---|---|
| **REM-009** class-PDF job id not tenant-namespaced | Open. `jobId = hash`; hash excludes tenant (`report-card-render.usecases.ts` l.117, `pdfHash`) | Tenant-scoped `ReportPdfJob` row; BullMQ id `"{schoolId}:{reportPdfJobId}"` (or `"{schoolId}:{hash}"` if no row); cache key stays the content hash; two-tenant test with identical payloads | R2.4 |
| **REM-010** publish races with sheet changes | Open. No lock or in-transaction recheck | Section 8.3: `FOR SHARE` on the class's sheets + fingerprint recheck + pointer update in one transaction; concurrency test on PostgreSQL (two connections, as done for Events in PR #101) | R2.2 (release path is rebuilt there) |
| **REM-011** status polling not bound to tenant/class | Open. `ClassPdfStatusUseCase` takes only `jobId` | Poll by `ReportPdfJob.id` looked up in the tenant schema (ownership is implied by schema), check `mayViewClass` for its class, then read the queue state; unknown ids → 404 | R2.4 |
| **REM-012** caller-controlled override | **Resolved** 2026-11-20 (`report_cards.publish_incomplete`, audited, tested) | Not re-implemented. Carried into `ReportRelease.policy` and `ReportCardRevision.incompleteOverride`. PD-3 only asks whether anything **beyond** it is wanted | — |
| **REM-013** no migration or HTTP tests | Partly open. One DB test exists (`class-branch.db.test.ts`); no populated-migration test; no route tests | R2.2 acceptance includes: populated-schema migration test for B1–B4 backfill; HTTP tests for visibility, release, withdraw, amendment, history, family scope; R2.4 adds queue/worker tests with disposable Redis | R2.2, R2.4 |
| **REM-014** hand-typed `CardTable` | Partly open. Generated client now has the columns; adapter still hand-typed | New revision repositories use generated Prisma delegate types from the start; `CardTable` removed when `ReportCard` access moves to the new repository | R2.2 |

---

## 11. Dependencies, risks and acceptance criteria

### 11.1 Dependencies

| Dependency | Relationship | Blocking? |
|---|---|---|
| **R0.5 bounded tenant pools** (PR #102 open) | Release transactions hold row locks and a pooled connection; issued-PDF and backfill jobs add connection demand. Design keeps transactions short and rendering outside them, so it is compatible with any pool bound. | **Not a blocker** for R2.1/R2.2 design or implementation. R2.2 load/capacity proof is re-run after R0.5 lands (PR #98 §5 order 10). |
| **R0.7 worker startup/shutdown** | Class-PDF worker (`class-pdf.worker.ts`) and any new issued-PDF / scheduled-release workers need deterministic start and graceful drain. | Blocks **scheduled release** (PD-2) and backfill option (b). Not a blocker for manual release. |
| **R0.6 bounded job orchestration** | Scheduled release sweeps, per-school backfill/PDF archive jobs, notification fan-out must be per-school idempotent and bounded. | Blocks scheduled release and multi-tenant backfill orchestration; manual per-school backfill does not need it. |
| **R0.2 fail-closed tenant migrations** | Expand/backfill migrations run per tenant. | Release gate: R2.2 migrations must not be applied to live tenants until R0.2 is proven, or must be applied with manual per-tenant verification. |
| **R0.1 build/start proof** | Worker-side document rendering must run in the built artefact. | Release gate, not design blocker. |
| **REM-077 audit outbox** | Implemented; report-card use cases must call `auditService.log` **inside** the transaction to benefit. | Adopted in R2.2. |
| **Grades module** | `REQUIRE_APPROVAL` is a constant (`sheet.policy.ts`); sheet reopen is the source of staleness. No change proposed to grades in R2.2. | PD-1 must state whether mark-sheet approval remains mandatory. |
| **R1.1 / Stage B frontend reconciliation** | Frontend report-card service uses non-existent routes. | Done after R2.2–R2.4 (PR #98 §5 order 8). |
| **R2.3 / R2.4** | Review desk and template/PDF work build on this model. | This document only defines their interfaces; it does not start them. |

### 11.2 Risks

| Risk | Impact | Mitigation |
|---|---|---|
| Schools issue cards before R2.2 ships | further irrecoverable history loss on unpublish/regenerate | Interim operating guidance: avoid unpublish/regenerate of released cards; or a small interim guard (product call, not in this PR) |
| Backfill provenance misunderstood | families/staff think old cards show original branding | `provenance` flags and UI labels; PD-8 |
| Approval step adds friction | slower release, adoption risk | PD-1 option to disable per school |
| Storage growth from issued PDFs | cost | PD-13 retention; content-addressed branding dedup |
| Ranking consistency across amendments | an amendment for one student changes class positions of others | Position is part of the frozen snapshot; amending one card does **not** recompute others' released positions. PD-17 confirms whether a re-rank amendment of the whole class is required |
| Lock contention at release | sheet transitions wait during release | `FOR SHARE` held only for row updates of ≤200 cards; rendering outside |
| Permission rollout to custom roles | users lose or lack abilities | explicit migration plan in R2.3, as done for REM-012 |
| Legacy columns hold unknown data | silent loss when contracted | inventory first (VR-3) |

### 11.3 Acceptance criteria

**R2.1 (this document) is accepted when:**

1. Every decision in section 12.1 has a recorded answer (or an explicit "use recommended default").
2. The lead confirms the requirement source (VR-1).
3. The inventory of section 6.3 step 1 has been run on at least one non-empty tenant, or the lead confirms no school has released cards yet (VR-2, VR-3).

**R2.2 must then demonstrate (proposed, refines PR #98 R2.2 acceptance):**

1. Changing, amending or withdrawing a released card never updates the released revision's content (repository test **and** DB trigger test).
2. Families can list and open the current and prior released revisions; never drafts, in-review, approved, withdrawn or discarded revisions (HTTP tests for student and guardian, including another family's child → 404).
3. Every transition writes an action row and an audit outbox event in the same transaction (actor, reason, from/to, revision ids).
4. A concurrent sheet reopen and card release cannot produce a released revision whose fingerprint differs from the published sheets at commit (two-connection PostgreSQL test) — closes REM-010.
5. Backfill on a populated schema with B1–B4 fixtures produces the expected revisions and pointers, is idempotent on a second run, and leaves legacy columns intact — part of REM-013.
6. Notification keys are revision-based; re-releasing does not double-send the same revision.
7. New repositories compile against generated Prisma types (REM-014).

---

## 12. Decisions

### 12.1 Product decisions (project lead)

Recommended defaults are offered only where the current system already behaves that way or the roadmap already constrains the answer. They are not approvals.

| # | Decision | Options | Recommended default and implication |
|---|---|---|---|
| **PD-1** | Is a report-level approval needed beyond mark-sheet approval? Which roles approve? How many steps? (roadmap §7 item 1) | (a) no — mark-sheet approval + `publish` permission is enough; (b) one review step; (c) configurable steps | **No default proposed for roles.** Data model supports (a)–(c). If undecided for v1, (a) preserves current behaviour and R2.2 can ship without R2.3. Who approves must be named by the lead. |
| **PD-2** | Manual only for v1, or scheduled release? (roadmap §7 item 2) | manual; scheduled after readiness recheck | **Manual for v1** (current behaviour; roadmap keeps scheduled out of the first slice). Scheduled depends on R0.6/R0.7. |
| **PD-3** | Partial release policy (roadmap §7 item 3) | see 8.2 for partial card and partial class | Partial card: **keep REM-012 decision**. Partial class: **keep current behaviour, recorded on the release**; stricter control only if requested. |
| **PD-4** | Separation of duties: may the preparer approve or release their own cards? | allow; allow but flag; forbid | Allow and record (no new rule invented); forbid only if the lead requires it. |
| **PD-5** | Peak school size and batch expectations (roadmap §7 item 5): students per class, classes per term, cards per release, concurrent releases | numbers | No default. Needed for R0.5 budget, release batch size and PDF capacity tests. |
| **PD-6** | Required sections before release (roadmap §7 item 4): teacher remark, principal remark, attendance, others | per section: required / optional / school setting | No default; today all are optional. |
| **PD-7** | Grading/assessment patterns to support (roadmap §7 item 4): weighting, rounding, exempt/pending/incomplete subjects, cumulative (multi-term) results | current only; specific additions | **Current patterns only** for R2.2 (roadmap non-goal: bespoke formulas). Any addition becomes a separate grades work item. |
| **PD-8** | Historical migration (roadmap §7 item 6): which existing records/documents must be migrated; treatment of legacy cards without snapshot; legacy `pdfUrl` files | see 6.2 B1–B4 and options (a)–(c) | **B1/B2 backfilled with option (a)**; B3 kept untouched and hidden from families as today; legacy `pdfUrl` decision deferred until VR-3 inventory. |
| **PD-9** | Amendment rules: who may open one; does the old version stay visible until the new one is released; is withdrawal a separate permission? | | Keep old version visible until replaced (no gap for families); amendment needs a reason. Permission choice is the lead's. |
| **PD-10** | When a source mark sheet is reopened after release: flag only, auto-open amendment, or auto-withdraw? | | **Flag only** (closest to today's `stale` behaviour); auto-withdraw would hide results without human review. |
| **PD-11** | What families see for amended/withdrawn cards: labels, whether the amendment reason is shown, whether withdrawn placeholders appear | | Show "Amended on {date}", hide internal reason, hide withdrawn cards entirely — needs confirmation. |
| **PD-12** | Branch-level operation: should BRANCH scope apply to generate/review/release (e.g. Branch Principal)? | | No default; today Branch Principal has no report-card permissions. |
| **PD-13** | Store issued PDFs at release, and retention period | store / render on demand; retention years | Store (recommended technically, TD-6); retention period is the lead's call (may be a legal/records question). |
| **PD-14** | Template assignment granularity: school, branch, level, class, per term | | School default + level + class, per term — confirm; branch only if PD-12 enables branch operation. Template editor limited to configuration, not layout design (roadmap non-goal). |
| **PD-15** | Notification channels and events (roadmap §7 item 7): release, amendment, withdrawal; guardians only or students too | | Release → guardians via existing channel policy (current). Amendment/withdrawal/students: no default. |
| **PD-16** | Access to report history after a student graduates or leaves | keep / remove / time-limited | No default. |
| **PD-17** | Positions after an amendment: re-rank only the amended card's snapshot, or require a whole-class re-release? | | Frozen positions per revision (no cascading changes to other families' released cards); confirm. |

### 12.2 Technical decisions (backend architect; listed for review, not product sign-off)

| # | Decision | Proposal |
|---|---|---|
| TD-1 | Slot + revision model vs. versioning columns on `ReportCard` | Slot + revision tables (section 5) |
| TD-2 | Enforce immutability in the database | Trigger rejecting content updates when `status <> 'draft'`; repository checks as well |
| TD-3 | Revision status type | New enum type or text + CHECK; do not alter `ReportCardStatus` |
| TD-4 | API compatibility | Keep existing routes mapped to the new model through R2.2; final contract in Stage B |
| TD-5 | Partially backfilled tenants at runtime | Refuse with a clear error (preferred) rather than lazy backfill on read |
| TD-6 | Historical rendering | Store issued PDF + keep renderer addressable by `renderVersion` (current and previous) |
| TD-7 | Release concurrency | `FOR SHARE` on the class's `ResultSheet` rows + in-transaction fingerprint recheck (8.3) |
| TD-8 | Class-PDF job identity | Tenant-scoped `ReportPdfJob` + namespaced BullMQ id (REM-009/011) |
| TD-9 | Audit | Log inside transactions to use the REM-077 outbox |
| TD-10 | Branding assets | Content-addressed immutable copies at freeze |

### 12.3 Unresolved technical questions and verification requirements

| # | Item |
|---|---|
| VR-1 | Confirm the proposal text matches PR #98 §3 (proposal file not available to this review). |
| VR-2 | Has any school released report cards on the current module in a live environment? Determines urgency of interim guidance and backfill scope. |
| VR-3 | Run the read-only inventory (6.3 step 1) on representative tenants, including legacy `pdfUrl` / `emailSentAt` / `smsSentAt` values and rows with `snapshot IS NULL`. |
| VR-4 | Runtime-verify the class-PDF queue and worker against disposable Redis and storage (REM-013; not covered by CI). |
| VR-5 | Measure render time and PDF size for a full class at PD-5 sizes to size issued-PDF archiving and release batches. |
| VR-6 | Confirm Supabase storage supports the immutable archive path layout and retention controls needed by PD-13. |
| VR-7 | Confirm whether `FOR SHARE` on `ResultSheet` rows is sufficient when a class subject has no sheet row yet (a sheet row is created on first score entry and starts in `draft`, so it cannot change the fingerprint before a locked transition; to be proven by the REM-010 test). |
| TQ-1 | Whether the review desk (R2.3) needs a per-class "batch submit" record in addition to per-revision actions. |
| TQ-2 | Whether the snapshot schema should move to `version: 2` to carry template/branding ids inside the JSON as well as in columns (redundant but self-describing). |

---

## 13. Source paths reviewed

- `apps/api/src/modules/report-cards/` (all files)
- `apps/api/src/modules/grades/domain/sheet.policy.ts`, `grades.permissions.ts`, `usecases/sheet-transition.usecase.ts`, `services/sheet-writer.ts`
- `apps/api/src/modules/audit/services/audit.service.ts`
- `apps/api/src/foundation/role-templates.registry.ts`, `foundation/features.registry.ts`
- `apps/api/src/modules/message-templates/domain/template-catalog.ts`
- `apps/api/src/infrastructure/jobs/queues/class-pdf.queue.ts`, `jobs/workers/class-pdf.worker.ts`, `jobs/index.ts`
- `apps/api/src/generated/tenant/index.d.ts` (`$ReportCardPayload`)
- `apps/api/prisma/tenant.prisma` (`ReportCard`, `ResultSheet`, `Grade`, `GradeScore`, `GradingScale`, `AssessmentScheme`, `SchoolSettings` report-card fields)
- `apps/api/prisma/tenant-migrations/20260729232519_tenant_baseline`, `20260818233340_add_report_card_letterhead`, `20261105090000_report_cards`
- `apps/api/tests/report-cards/` (all files), `apps/api/tests/contracts/parity.test.ts`
- `apps/web/src/features/report-cards/services/report-card.api.ts`, `packages/contracts/src/report-cards.ts`
- `docs/backend/modules/report-cards.md`, `docs/REPORT_CARDS_NOTES.md`, `docs/backend/BACKEND_REMEDIATION_REGISTER.md` (REM-009–REM-014, REM-077)
- PR #98 `docs/audit/06-independent-review-and-roadmap.md` (sections 3, 4, 5, 7, 9, 10)
