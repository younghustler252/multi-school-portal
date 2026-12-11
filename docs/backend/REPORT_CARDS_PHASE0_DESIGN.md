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

**Requirement source.** Requirements come from the product proposal *Report Cards & Academic Reporting System* (`multi_school_portal_report_cards_proposal(1).docx`, seven pages, in the project lead's Library), cited below as "proposal §n". It was read in full for this design; section 1.6 reconciles each proposal area with the source and with this design. PR #98 §3 (proposal-vs-implementation comparison) and §7 (product decisions) remain the roadmap framing. The proposal's own §16 directional decisions (evolve the module; lifecycle separating submission, review/approval and publication; revision-aware corrections; managed, versioned templates; published reports as historical snapshots; phased delivery after audit) are the premises of this design; approving R2.1 approves the design built on them, not new roadmap scope.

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
| Fingerprint covers every source of the card | Partial | `fingerprintOf` covers only published/locked sheets and their `publishedAt`. A class subject added after generation (`classes/repositories/class.repository.impl.ts` `classSubject.create`/`createMany`, `sessions/services/term-rollover.ts`) changes the card's missing-subject list without making it stale; an enrolment change changes the class list (positions, `outOf`) without making it stale. |
| Partial-class publication | Unapproved side effect | `POST /publish` accepts any subset of card ids (`PublishDto.ids`); nothing checks the rest of the class. This is not an approved school policy (PR #98 §7 decision 3). |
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
| Subject results hidden from families until report release (proposal §10 "unavailable before authorised release", §14 "partial subject-by-subject release" not in first release unless approved) | **Conflicts** | Families already see each subject's results as soon as its mark sheet is published, independently of any report card: students and guardians hold `grades.view` OWN (`foundation/role-templates.registry.ts`), `grades/services/grades-scope.ts` returns published/locked sheets for OWN, served by `GET /grades` (`grades/routes/grades-sheets.routes.ts`). Decision PD-18. |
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

### 1.6 Reconciliation with the proposal

| Proposal requirement | Current source | This design | Where / when |
|---|---|---|---|
| **§5 Lifecycle**: Draft → Submitted for Review → Under Review → Returned for Correction → Resubmitted → Approved → Ready for Publication → Published; a change to an approved report creates a new revision, invalidates the approval and keeps the prior version | `draft → published → sent` only (1.2) | Section 2.2 adopts the proposal's states one-for-one (stored or derived, see 2.2 table); returns and post-approval changes always produce a new revision; prior revisions kept | §2, §4, §5; R2.2 (states, revisions), R2.3 (review desk) |
| **§6 Approval queue**: overview counts (expected, not started, drafts, submitted, returned, approved, ready, published), filters (period, branch, class, teacher, subject, reviewer, status), attention indicators, review screen with revision history, approve / return with reason / request clarification; approval ≠ publication | `ClassOverviewUseCase` counts only `noCard/draft/published/stale` and subject publication progress | Derived statuses in 2.3 produce exactly the proposal's counts; actions in 4.1; "request clarification" is optional (deferred to R2.3); approval never releases by itself (2.2 rule 7) | R2.3 |
| **§7 Template Studio**: create, edit, duplicate, preview (sample data), archive, school default; branding, layout, sections, labels; assign by class, level, branch or reporting period; templates control presentation only; versions; published reports keep their version | Four code templates, one school setting, letterhead upload, preview of a real card (1.3) | Section 7: immutable template versions, assignment by class/level/branch/period, presentation-only config (no grading logic), frozen per revision, issued PDF stored; arbitrary drag-and-drop designer stays a non-goal (proposal §14) | R2.4 |
| **§8 Grading**: school scales, boundaries, descriptions, pass thresholds; components and weightings with consistency validation; manual final-result mode; consistent rounding/display; validation of missing/out-of-range; absent, exempt, pending, incomplete per school policy; first release covers common patterns only | Grades module: one scale per level with bands `minScore`/`grade`/`remark`/`isPass` (pass threshold); one scheme per level, components `ca`/`exam` whose `maxScore`s must total 100 (`grades/domain/grades.policy.ts` `SCHEME_TOTAL`) — weighting is expressed through max scores; out-of-range rejected per score (`problemWithScore`); completeness enforced at sheet submit and publish (`sheet-transition.usecase.ts`); absent counts 0; average rounded to 2 dp; **no** manual final-result mode, **no** exempt/pending/incomplete states, **no** configurable rounding | Report cards consume grades; they do not duplicate grading. Extending grading patterns is a Grades-module change decided by PD-7 and is not part of R2.2 | PD-7; any extension is outside R2.2 and would be scheduled through PR #98 |
| **§9 Teacher workspace**: assigned classes/subjects, class grid, student detail, autosave/save feedback, bulk entry, keyboard, paste/import, completion progress, blocked submission when incomplete | Implemented at subject level by the Grades module: per-subject mark sheet (`draft → submitted → approved → published → locked`, reopen with reason), batch score save with per-row skip reasons, row lock, completion counts in `GET /grades/sheets`, submit refused with the list of incomplete students. `REQUIRE_APPROVAL` is a constant, not a school setting. Autosave, keyboard navigation and paste/import are frontend concerns not verified here | **Two levels, no duplication**: the subject-level results workspace stays the Grades module (the authoritative result records, proposal §11 "reuse existing academic records"). The report-level workflow starts from published/locked sheets; the class teacher's "submission" in 4.1 is submission of the assembled report (remarks, readiness), not re-entry of marks (see 2.5) | Grades unchanged in R2.2 except the lock protocol in 8.3; UX items via R1.1/Stage B |
| **§10 Publication**: separate from entry and approval; leader/admin controls release for a reporting period; manual first, scheduled only with readiness recheck; default all-required; partial release only as explicit school policy; bulk release reports successful, failed and pending; controlled, auditable, communicated amendments | Publish separate (only admin/principal hold `report_cards.publish`; teachers do not — matches §14 non-goal "teacher-controlled publication"); per-card outcomes returned; partial release possible as a side effect (1.2) | Section 8: readiness, all-required safe default, partial release only after PD-3, transactional release, `ReportRelease` record; scheduled release only with recheck (PD-2); asynchronous bulk outcomes include `pending` | R2.2 (release), R0.6/R0.7 for scheduled/async |
| **§10 Family report**: school, student, class, period, subjects; grades explained by the configured scale; comments/attendance only when configured; secure PDF; prior released reports; read-only, unavailable before release | Snapshot carries each subject's frozen scale (`scale` in `CardSnapshot`), attendance, remarks; OWN sees only published/sent cards; no history. Subject results are visible earlier through Grades (1.4) | Section 9: released revision + history; PD-6 for configured sections; PD-18 for subject-results visibility before release | R2.2, R2.4 (PDF) |
| **§11 Principles**: reuse academic records; separate responsibilities; preserve revisions with data and template version; server-side permissions incl. branch/class/subject/period/state; tenant boundaries on documents; bulk/background processing with progress and retries; audit of submit/review/return/approve/publish/amend with reasons | Partially (1.4, 1.5); class-PDF job ids not tenant-bound (REM-009/011) | §5 (revisions, template/branding version), §3 (permissions), §10 (REM-009/011), 4.2 (audit in-transaction via outbox), 8.4 / 11.1 (background work through R0.6/R0.7) | R2.2–R2.4 |
| **§12 Conceptual data areas** | — | Settings/scales/assessment → existing Grades tables; templates + immutable versions → `ReportTemplate*`; card records + revisions → `ReportCard` + `ReportCardRevision`; subject-result snapshots → revision `snapshot`; approval steps/actions → `ReportCardAction` (+ step configuration if PD-1 chooses multi-level); publication batches → `ReportRelease`; documents → `ReportDocument`; audit → actions + audit outbox | §5 |
| **§13 Phases 0–6** | — | Execution order stays PR #98 (R2.1–R2.4). Proposal phase 1 (reporting foundation) and phase 2 (teacher workspace) largely exist in the Grades module; gaps are PD-7 items, not new roadmap items in this PR | PR #98 |
| **§14 Non-goals for first release** | — | Respected: no free-form designer, no competency/rubric grading, no teacher-controlled publication, no per-school formulas; subject-by-subject partial release only if approved (PD-3, PD-18) | — |
| **§17 Open questions** | — | Map one-for-one to PR #98 §7 decisions and PD items in 12.4; "which grading patterns are already supported" is answered by the §8 row above | §12 |

---

## 2. Proposed end-to-end lifecycle

### 2.1 Core idea

Split today's single mutable row into:

- **Report card (slot)** — the existing `ReportCard` row: one per student per term, stable id, holds pointers.
- **Revision** — an immutable-once-frozen version of the card's content (snapshot, remarks, template version, branding snapshot, computed figures). Every change after release creates a new revision. Families only ever see revisions that were released.

### 2.2 Revision states

The proposal's states (proposal §5) map to stored revision statuses and two derived labels:

| Proposal state | Representation | Meaning here |
|---|---|---|
| Draft | stored `draft` | content being prepared; the only mutable state |
| Submitted for Review | stored `submitted` | submission validations passed; content frozen (`contentHash`) |
| Under Review | stored `under_review` | a reviewer has claimed it (`claim` action) |
| Returned for Correction | stored `returned` | reviewer returned it with a required reason; **frozen and terminal** — corrections are made in a new revision |
| Resubmitted | derived label | a `submitted`/`under_review` revision whose `basedOnRevisionId` is a `returned` revision |
| Approved | stored `approved` | all required approval steps effective (PD-1) |
| Ready for Publication | derived label | `approved` **and** the readiness checks of 8.1 pass now. Derived, not stored, because readiness depends on sources that can change after approval; release recomputes it inside its transaction (8.3) |
| Published / Released | stored `released` | visible to the authorised family audience |
| (history) | stored `superseded`, `withdrawn`, `replaced`, `discarded` | see below |

```mermaid
stateDiagram-v2
    [*] --> draft : generate, correct a returned revision, or open amendment (new revision)
    draft --> draft : rebuild from published sheets, edit remarks
    draft --> submitted : submit (validations pass, content frozen)
    submitted --> under_review : reviewer claims
    submitted --> draft : recall by submitter before claim (PD-4/R2.3)
    under_review --> returned : return with reason
    submitted --> returned : return with reason
    under_review --> approved : all required approval steps (PD-1)
    approved --> released : release, readiness rechecked (PD-2, PD-3)
    approved --> replaced : content must change (source change, correction) - new revision n+1
    released --> superseded : a later revision of the same card is released
    released --> withdrawn : withdraw with reason
    draft --> discarded : abandoned
    returned --> [*]
    replaced --> [*]
    superseded --> [*]
    withdrawn --> [*]
```

Rules:

1. Content (snapshot, remarks, figures, template version, branding snapshot) is mutable **only in `draft`**. Submitting freezes it and computes `contentHash`. A frozen revision is never reopened.
2. **Return creates history, not an edit.** A returned revision stays `returned` with its reason. The correction is a new revision *n+1* (`basedOnRevisionId = n`, `origin = correction`) that goes through submission again; the reviewer can compare *n* and *n+1* (proposal §6, §15 "verify the next revision"). Any approvals recorded on *n* are cancelled by appending `invalidate` actions that reference them; existing action rows are never updated or deleted (5.1).
3. **A change after approval creates a new revision** (proposal §5 important rule): the approved revision becomes `replaced`, its approvals are invalidated by appended `invalidate` actions, and *n+1* must be reviewed again under PD-1.
4. `released`, `superseded`, `withdrawn`, `returned`, `replaced` and `discarded` are terminal for content. A released revision is never updated except for its status transition to `superseded`/`withdrawn` and the matching timestamps.
5. Each card has at most one open (`draft`/`submitted`/`under_review`/`approved`) revision and at most one `released` revision at a time.
6. An amendment opens revision *n+1* as a copy of the released revision *n*; *n* stays visible to families until *n+1* is released (PD-9 may instead require withdrawing *n* first).
7. **Approval never releases.** Release is a separate, explicitly authorised action (proposal §6, §10). Automatic release on approval is not part of this design; it would need an explicit school policy approved under PD-2.
8. Today's `unpublish` becomes **withdraw**: the released revision moves to `withdrawn` with a reason; it is not returned to draft. To fix and re-issue, the school opens an amendment.
9. Whether a review step applies at all, and how many steps, is PD-1. The model supports one or several steps; it does not assume either.

### 2.3 Card-level (derived) status for lists and dashboards

| Derived status | Condition |
|---|---|
| `not_started` | slot expected (student on the class list) but no revision — the proposal's "expected / not started" counts |
| `draft` / `submitted` / `under_review` / `approved` | latest open revision state, no released revision |
| `returned` | latest revision `returned` and no newer open revision yet |
| `resubmitted` | open revision is `submitted`/`under_review` and based on a `returned` revision |
| `ready_for_publication` | open revision `approved` and readiness (8.1) passes |
| `released` | released revision exists, no open revision |
| `amendment_in_progress` | released revision exists **and** an open revision exists |
| `withdrawn` | latest revision withdrawn, nothing released |

Delivery (`sent`) stops being a card state; it becomes notification records per release (section 9).

### 2.4 End-to-end flow

```mermaid
flowchart LR
    A[Mark sheets: enter → submit → approve → publish/lock<br/>grades module, unchanged] --> B[Generate drafts<br/>class teacher / admin]
    B --> C[Remarks<br/>teacher + principal]
    C --> D[Submit<br/>content frozen]
    D --> E{Review desk<br/>steps per PD-1}
    E -- return with reason --> R[New revision n+1<br/>correction] --> C
    E -- approve --> F[Ready for publication<br/>readiness, section 8]
    F --> G[Release batch<br/>manual v1, PD-2]
    G --> H[Issued document stored<br/>section 6]
    G --> I[Notify families<br/>section 9]
    H --> J[Family history<br/>released + superseded]
    J --> K{Correction needed?}
    K -- yes --> L[Open amendment → revision n+1 draft] --> C
    K -- withdraw --> M[Withdraw with reason]
```

### 2.5 Relationship to the Grades module (teacher results workspace)

| Level | Owner module | Who | Workflow | Authoritative data |
|---|---|---|---|---|
| Subject results | **Grades** (existing) | subject teacher enters; approver approves; leader publishes/locks; `grades.reopen` reopens | mark sheet `draft → submitted → approved → published → locked`, reopen with reason | `ResultSheet`, `Grade`, `GradeScore`, frozen per-sheet `scale` |
| Assembled report | **Report Cards** (this design) | class teacher generates and remarks; principal remarks; reviewer approves/returns (PD-1); leader releases | revision lifecycle (2.2) | `ReportCardRevision.snapshot` built only from published/locked sheets |

- Report cards never write marks and never duplicate grade entry (proposal §11). A correction to a mark is made by reopening the mark sheet in Grades; the report then needs a new revision (rule 3).
- Teacher-workspace items in proposal §9 that already exist at subject level (class grid, batch save with feedback, completion progress, blocked incomplete submission) are reused. Items not verified in source (autosave, keyboard navigation, spreadsheet paste/import) are frontend work under R1.1/Stage B, not R2.2.
- `REQUIRE_APPROVAL` for mark sheets is a code constant (`grades/domain/sheet.policy.ts`). Whether it becomes a school setting is part of PD-1 because it interacts with report-level approval.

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
| Submit for review | covered by `report_cards.generate` | as generate | |
| Claim for review (Under Review) | `report_cards.review` (**proposed**) | as review | |
| Approve / return | `report_cards.review` (**proposed**) | ALL (+ BRANCH if PD-12) | Separation of duties PD-4 |
| Release | `report_cards.publish` (existing, renamed in UI "release") | ALL (+ BRANCH if PD-12) | |
| Release with missing subjects | `report_cards.publish_incomplete` (existing) | ALL | REM-012 decision retained |
| Release a partial class | none until PD-3 is decided; `report_cards.publish_partial_class` (**proposed, only if PD-3 approves partial-class release controlled by a permission**) | ALL | Default is no partial-class release (section 8.2) |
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
| Submit | generate holder | submission validations (R1–R3, R5 of 8.1) pass and the submitter confirms (proposal §9); freezes content; `draft → submitted`; records `submit` with `contentHash` |
| Claim | review holder | `submitted → under_review`; records `claim` (shows who is reviewing, proposal §5 "Under Review") |
| Approve | review holder | revision `under_review`, `contentHash` unchanged; records `approve` with its `step`; becomes `approved` when every step required by PD-1 is effective |
| Return | review holder | reason required (min length as for unpublish today: 5); `submitted`/`under_review → returned`; appends `return`, plus one `invalidate` action per approval already recorded on it |
| Correct | generate holder | opens revision *n+1* (`draft`, `basedOnRevisionId = n`, `origin = correction`) from the returned revision; its next submission is shown as "Resubmitted" |
| Request clarification | review holder | optional (proposal §6 "where supported"); a comment action without a status change — deferred to R2.3 |
| Recall | submitter | optional: `submitted → draft` before anyone claims it (R2.3, with PD-4) |

**Approval invalidation:** an approval is bound to the revision and the `contentHash` it approved; a frozen revision never changes, so an approval can only be cancelled, never "go stale silently". It is cancelled by an appended `invalidate` action that references it — on return, or when an approved revision is `replaced` because its content must change (source change detected at release, or a correction). The approval row itself is never changed. An approval is *effective* only if no `invalidate` action references it. Release re-checks the source fingerprint inside its transaction (8.3); a stale approved revision is refused and must be replaced by a new revision, so an approval of stale content can never be released.

**Separation of duties (PD-4):** whether the person who generated/edited may approve their own revision. Recommended default: allowed, but recorded; enforce separation only if the school enables it.

### 4.2 After release (correction)

| Situation | Action | Result |
|---|---|---|
| Error found in a released card | open amendment (reason required) | revision *n+1* draft copied from *n*; *n* stays visible (PD-9) |
| Source mark sheet reopened and republished | staff see "source changed" on the card; amendment is opened manually or automatically (PD-10) | released revision unchanged until *n+1* is released |
| Card must be hidden immediately | withdraw (reason required) | *n* → `withdrawn`; families no longer see it; history retained |
| Amendment released | release *n+1* | *n* → `superseded`; families see *n+1* as current and *n* in history (PD-11 on labelling) |
| Amendment abandoned | discard | *n+1* → `discarded`; *n* unaffected |

An amendment revision follows the same review path as any revision (proposal §5: "route the new revision through the required review"); PD-1 decides whether amendments may use a shorter path.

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
| `ReportCard` (existing, becomes slot) | `id`, `studentId`, `termId`, `classId`, **`releasedRevisionId`** (nullable), **`openRevisionId`** (nullable), each covered by a **composite** foreign key (section 5.2); legacy columns kept until the contract step | pointers change; identity stable |
| `ReportCardRevision` (new) | `id`, `reportCardId` FK, `revisionNumber` (unique with `reportCardId`), `status` (`draft, submitted, under_review, returned, approved, released, superseded, withdrawn, replaced, discarded`), `basedOnRevisionId`, `snapshot` JSONB (carries `snapshot.version`), `sourceFingerprint`, `teacherRemark`, `principalRemark`, `totalScore`, `averageScore`, `position`, `totalStudents`, `templateVersionId`, `brandingSnapshotId`, `contentHash`, `incompleteOverride`, `missingSubjects` JSONB, `amendmentReason`, `withdrawReason`, `releaseId`, `createdById/At`, `submittedById/At`, `approvedById/At`, `releasedById/At`, `supersededAt`, `withdrawnById/At`, `origin` (`generated`, `correction`, `amendment`, `backfill`) | content columns writable only while `draft` |
| `ReportCardAction` (new, append-only) | `id`, `revisionId`, `action` (`generate, rebuild, remark, submit, claim, return, approve, invalidate, clarify, recall, correct_open, replace, release, withdraw, amend_open, discard, supersede`), `step`, `actorId` (null for system actions), `reason`, `fromStatus`, `toStatus`, `contentHash`, **`refersToActionId`** (FK to `ReportCardAction.id`; required for `invalidate`, which names the approval it cancels), `createdAt` | insert only; no column is ever updated, no row deleted (enforced by trigger, invariant 8) |
| `ReportRelease` (new) | `id`, `classId`, `termId`, `mode` (`manual`, `scheduled`), `scheduledFor`, `policy` (`all_required`, `partial_cards`, `partial_class`), `readiness` JSONB summary, `actorId`, `createdAt` | insert only |
| `ReportTemplate` / `ReportTemplateVersion` / `ReportTemplateAssignment` (new) | section 7 | versions immutable |
| `ReportBrandingSnapshot` (new) | `id`, `hash` unique, `schoolName`, `motto`, `address`, colours, immutable asset references (logo, stamp, signature, letterhead + offsets), `createdAt` | immutable, content-addressed |
| `ReportDocument` (new) | `id`, `revisionId`, `kind` (`single`), `storagePath` (archive path, not the cache folder), `sha256`, `byteSize`, `renderVersion`, `templateVersionId`, `brandingSnapshotId`, `origin` (`release`, `backfill`), `createdAt` | immutable |
| `ReportPdfJob` (new, R2.4) | `id` uuid, `classId`, `termId`, `template`, `include`, `contentHash`, `status`, `requestedById`, `createdAt`, `finishedAt`, `error` | worker updates status |

### 5.2 Invariants (to be enforced and tested in R2.2)

1. At most one `released` and at most one open revision per card — enforced by partial unique indexes (`WHERE status = 'released'`, `WHERE status IN ('draft','submitted','under_review','approved')`).
2. Content columns of a non-draft revision cannot change — enforced in the repository **and** by a database trigger (TD-2) so no code path, script or future module can mutate released history.
3. **Same-card pointers are enforced by the database, not by application code alone.**
   - `ReportCardRevision` gets `UNIQUE ("reportCardId", "id")` (in addition to its primary key).
   - `ReportCard` gets two composite foreign keys: `("id", "releasedRevisionId") REFERENCES "ReportCardRevision" ("reportCardId", "id")` and `("id", "openRevisionId") REFERENCES "ReportCardRevision" ("reportCardId", "id")`, both `ON DELETE RESTRICT`. With the default `MATCH SIMPLE`, a null pointer is not checked and a non-null pointer must name a revision **of the same card**.
   - Status coherence (the released pointer names a `released` revision; the open pointer names a `draft`/`submitted`/`under_review`/`approved` revision) cannot be expressed as a plain foreign key because the target status changes. It is enforced by a `DEFERRABLE INITIALLY DEFERRED` constraint trigger on both tables that re-checks the pointers at commit, so a release transaction may move statuses and pointers in any order but cannot commit an inconsistent state.
   - If the Prisma schema cannot express a composite relation that reuses `ReportCard.id`, the constraints are written in the SQL migration (as other hand-written tenant migrations already do) and a migration test asserts they exist, so `prisma migrate diff` drift is detected (TD-11).
4. Family reads go through `releasedRevisionId` (current) and revisions with status in (`released`, `superseded`) (history). No other status is ever returned to OWN scope.
5. Notification idempotency keys use the revision id, not a timestamp.
6. Release, supersede and the `ReportCard` pointer update happen in one transaction.
7. Revision status uses a new enum or text + CHECK constraint; the existing `ReportCardStatus` enum is not extended (TD-3).
8. `ReportCardAction` rows are immutable: a trigger rejects `UPDATE` and `DELETE` (and the application role is not granted them, where the deployment's role model allows). Corrections to history are new rows (`invalidate`, `withdraw`, `supersede`), never edits.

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
| R4 | Approved (all required steps effective) | — | always; steps per PD-1 |
| R5 | Required sections present (teacher remark, principal remark, attendance…) | — | per PD-6 |
| R6 | Template/branding resolvable | renderer fallback | freeze must succeed |
| R7 | Student still on class list for the term | generation only | recheck at release (withdrawn/transferred students) |

Class readiness summary (for the review desk/overview): counts per derived status, per failing check, and subject publication progress. The current `ClassOverviewUseCase` counts are the starting point.

### 8.2 Partial release — two distinct dimensions

| Dimension | Today | Options for PD-3 |
|---|---|---|
| **Partial card** (card released with missing subjects) | allowed per action with `allowMissing` + `report_cards.publish_incomplete`, audited (REM-012 decision 2026-11-20) | Already decided (REM-012). Kept as is; this design does not reopen it. |
| **Partial class** (some students released, others not) | possible only as a side effect: `publish` accepts any subset of card ids and does not look at the rest of the class | **Undecided — PD-3.** Options: (a) not allowed; (b) allowed only under an explicit, persisted school policy; (c) allowed only with a separate sensitive permission; (d) (b) and (c) together. Each permitted partial release records a reason and the students left out. |

| **Partial period** (some classes of the reporting period released while others are pending — proposal §17) | possible: publishing is per class | **Undecided — PD-3.** Same options as partial class. |
| **Subject results before report release** (each subject visible to families once its mark sheet is published) | happens today through `GET /grades` (1.4) | **Undecided — PD-18.** (a) keep (subject results are released subject by subject, the report is a later consolidated document); (b) hide subject results from families until the report card containing them is released; (c) school policy. |

The dimensions are independent. `allowMissing` + `report_cards.publish_incomplete` answers "may one card go out with subjects missing?"; it does **not** answer "may some students' cards go out while classmates' do not?", and must not be used as authority for the second.

**Recommended safe default until PD-3 is approved: all-required, no partial release within a class or across the classes of a reporting period** (proposal §10: "Default to all-required-reports readiness before release"; the proposal makes release a leader action "for a reporting period"). The existing endpoint's acceptance of an arbitrary id subset is an implementation side effect, not approved policy (PR #98 §7 decision 3; the proposal requires partial release to be an intentional school policy). Under this default:

- A first release for a reporting period (term), within the releaser's scope (the school; a branch only if PD-12 enables branch operation), is accepted only when **every** expected card in that scope has a revision that passes readiness (8.1); otherwise the whole request is refused with the per-class and per-student blockers, and nothing is released. Large periods are released as one logical release processed in bounded batches (R0.6), each batch transactional per class (8.3); the release reports successful, failed and pending cards (proposal §10).
- Card-level `allowMissing` still applies inside an all-required release (a card may lack subjects if REM-012 permits it), because that is a separate, already-approved decision.
- Releasing an **amendment** of an already-released card, and releasing the card of a student who joined the class list after the class was released, are not partial-class releases (the class has already been released as a whole). Whether the lead agrees with these two carve-outs is part of PD-3.
- `ReportRelease.policy` records `all_required` (or, once approved, `partial_class` with the reason and the excluded students).

Implication: schools that today publish class by class, or card by card, would lose that ability until PD-3 approves a policy. PD-18 is related but separate: it concerns subject results shown through Grades, not report cards. The lead should also confirm that the REM-012 permission (`report_cards.publish_incomplete`) is the explicit approval that proposal §14 requires for releasing a card with subjects missing. This is the intended effect of a safe default and should be communicated before R2.2 ships.

### 8.3 Transactional release (closes REM-010 when implemented and proved)

> **Status: unresolved.** The synchronisation protocol below is a proposal. It is not claimed to prevent interleaving until the two-connection PostgreSQL tests in VR-7 pass against the real grade write paths.

**Why row locks on `ResultSheet` are not enough.** A `SELECT … FOR SHARE` over the class's `ResultSheet` rows locks only rows that already exist. A sheet created concurrently is a phantom to that query, and so is a class subject added concurrently. Source check of the write paths:

| Write path | Affects report-card inputs | Current locking |
|---|---|---|
| Sheet transitions publish / lock / reopen (`grades/usecases/sheet-transition.usecase.ts`) | yes: fingerprint, scores, scale | `lockSheet` → `SELECT … FROM "ResultSheet" WHERE id = … FOR UPDATE`, inside a transaction |
| First sheet creation (`grades/repositories/grades-sheets.repository.ts#createSheet`, called from `save-scores.usecase.ts` **before** its transaction) | creates a `draft` sheet; not itself in the fingerprint, but it is the row later transitions lock | none; plain `create` outside any transaction, unique-violation retry |
| Score saves on a draft sheet (`save-scores.usecase.ts`) | no (draft sheets are never read by report cards) | `lockSheet` inside a transaction |
| Class-subject create / update / delete (`classes/repositories/class.repository.impl.ts` lines 197, 208, 217, 530, 545, 556; `sessions/services/term-rollover.ts` line 66) | yes: the set of subjects, hence the missing list | none for report cards |
| Enrolment changes for the class and term | yes: class list, positions, `outOf` | none for report cards |

**Proposed protocol (TD-7): one transaction-scoped advisory lock per class and term.**

- Key: `hashtextextended('report-sources:' || classId || ':' || termId, 0)`, in the tenant schema's transaction. (Keys are per tenant connection/schema; the class id is a UUID, so collisions across tenants do not matter for correctness, only for contention.)
- **Every writer** of a report-card input takes `pg_advisory_xact_lock_shared(key)` inside its transaction **before** reading or writing: sheet transitions, first-sheet creation (moved into a transaction that takes the lock), class-subject create/update/delete/rollover, and enrolment changes that alter the class list. Writers do not block each other.
- **Release** takes `pg_advisory_xact_lock(key)` (exclusive) as its first statement. It waits for in-flight writers and blocks new ones until commit.
- Call it with `$executeRaw`, not `$queryRaw`/`$queryRawUnsafe`: PR #101 showed that `pg_advisory_xact_lock` returns `void`, which the Prisma pg adapter cannot deserialise (R3.1).

Release transaction, per class and term:

1. Take the exclusive advisory lock above.
2. Recompute the current source fingerprint — extended (TD-12) to cover the published sheets **and** the class-subject set **and** the class-list membership — and reject revisions whose `sourceFingerprint` differs (`stale`).
3. Lock the card rows (`FOR UPDATE`); re-check revision status, readiness (8.1) and the partial-class policy (8.2).
4. Update revision statuses, supersede previous released revisions, update `ReportCard` pointers, insert `ReportRelease` and `ReportCardAction` rows, call `auditService.log` (outbox).
5. Commit; then enqueue issued-PDF rendering and notifications (outside the transaction, idempotent by revision id).

Alternatives considered (TD-7 records the choice):

- **Lock the stable parent `Class` row** (`FOR UPDATE` in release, `FOR SHARE` in writers). Works for phantoms, but a `FOR UPDATE` on `Class` also blocks every unrelated insert that takes `FOR KEY SHARE` on it through a foreign key (attendance, enrolment, and so on) for the length of the release.
- **Lock all `ClassSubject` rows of the class and term.** Covers first-sheet creation (the parent row exists) but not a class subject inserted concurrently, so it does not close the subject-set phantom.
- **`SERIALIZABLE` isolation for the release transaction.** Correct without a protocol, but every writer path must tolerate serialization failures and retries; higher operational risk.

Until VR-7 proves the chosen protocol, REM-010 stays **open**.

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
| **REM-010** publish races with sheet changes | Open. No lock or in-transaction recheck; first-sheet creation and class-subject changes take no lock at all | Section 8.3 (unresolved until proved): per class/term advisory lock — shared in every source writer, exclusive in release — plus an extended fingerprint recheck in the release transaction. Two-connection PostgreSQL tests for reopen, publish, first-sheet creation and class-subject insertion (VR-7) | R2.2 (release path and the grade/class writers are changed there) |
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
| Lock contention at release | grade and class-subject writers for that class/term wait during release | exclusive advisory lock held only for row updates of ≤200 cards; rendering outside; writers share the lock among themselves |
| Missed writer in the lock protocol | a write path that skips the shared lock reopens the race | VR-7 enumerates every write path; an architecture test (like `tests/architecture/teaching-ownership.test.ts`) asserts writers call the shared-lock helper |
| Permission rollout to custom roles | users lose or lack abilities | explicit migration plan in R2.3, as done for REM-012 |
| Legacy columns hold unknown data | silent loss when contracted | inventory first (VR-3) |

### 11.3 Acceptance criteria

This section follows the R2.1 acceptance in PR #98 (§4 Phase 2): *"approved product decisions, workflow diagrams, permission matrix, data model proposal and migration/backfill plan. No schema implementation before design approval."* It does not enlarge that gate. Section 12.4 says which decision belongs to which gate.

**R2.1 (this document) is accepted when:**

1. The seven Report Cards product decisions in PR #98 §7 are approved and recorded. They correspond to PD-1, PD-2, PD-3 + PD-18, PD-5, PD-6 + PD-7, PD-8 and PD-15 (mapping in 12.4). The template-assignment rules named in the R2.1 work list (PD-14, at the level of granularity) are recorded with them.
2. The workflow (sections 2 and 4), permission matrix (section 3), data-model proposal (section 5) and migration/backfill design (section 6) are approved, including the technical decisions marked "R2.1" in 12.2.

**Gates before R2.2 implementation or migration (not conditions for reviewing or approving this document):**

1. Decisions classified "before R2.2" in 12.4 are recorded (PD-9, PD-10, PD-11, PD-17).
2. **Mandatory pre-migration gate:** the read-only inventory of section 6.3 step 1 has been run on every tenant that will be migrated (VR-2, VR-3), and its results are reviewed against PD-8 before any expand/backfill migration is applied.
3. The VR-7 concurrency tests are written and pass before the release path ships (REM-010).
4. R0.2 proof, or manual per-tenant verification, before migrations are applied to live tenants (11.1).

**R2.2 must then demonstrate (proposed, refines PR #98 R2.2 acceptance):**

1. Changing, amending or withdrawing a released card never updates the released revision's content (repository test **and** DB trigger test).
2. Families can list and open the current and prior released revisions; never revisions in any other status (HTTP tests for student and guardian, including another family's child → 404).
3. Every transition writes an action row and an audit outbox event in the same transaction (actor, reason, from/to, revision ids).
4. Concurrent source writes (sheet reopen, sheet publish, first-sheet creation, class-subject insertion/deletion, enrolment change) and a card release cannot produce a released revision whose source fingerprint differs from the committed sources (two-connection PostgreSQL tests, VR-7) — closes REM-010.
5. The database rejects a `ReportCard` pointer to another card's revision (composite FK test) and an update or delete of a `ReportCardAction` row (trigger test).
6. While PD-3 is undecided or decided as "not allowed", a first release for a reporting period that does not cover every expected card in the releaser's scope is refused and releases nothing.
7. A returned revision is never edited: a correction is a new revision, and approvals on the returned or replaced revision are cancelled by appended `invalidate` actions (repository test + trigger test).
8. Backfill on a populated schema with B1–B4 fixtures produces the expected revisions and pointers, is idempotent on a second run, and leaves legacy columns intact — part of REM-013.
9. Notification keys are revision-based; re-releasing does not double-send the same revision.
10. New repositories compile against generated Prisma types (REM-014).

---

## 12. Decisions

### 12.1 Product decisions (project lead)

Recommended defaults are offered only where the current system already behaves that way or the roadmap already constrains the answer. They are not approvals.

| # | Decision | Options | Recommended default and implication |
|---|---|---|---|
| **PD-1** | Approval levels: which steps are required by default and which can schools configure; who approves; whether mark-sheet approval (`REQUIRE_APPROVAL`, a constant today) becomes a school setting; whether amendments take the same path (roadmap §7 item 1; proposal §17 q1) | (a) mark-sheet approval only, report goes straight from submission to approval by the releaser; (b) one report-level review step; (c) configurable steps | **No default proposed for roles or levels.** The proposal puts "teacher submission and school-leader approval" in first-release scope (§14) and separates approval from publication (§6); the model supports (a)–(c). |
| **PD-2** | Manual only for v1, or scheduled release? Is automatic release on approval ever allowed? (roadmap §7 item 2; proposal §6, §10, §17 q2) | manual; scheduled with readiness recheck; auto-release by explicit school policy | **Manual for v1**, no auto-release on approval (current behaviour; proposal "manual release first"; roadmap keeps scheduled out of the first slice). Scheduled depends on R0.6/R0.7. |
| **PD-3** | Partial release within a class and across the classes of a reporting period (roadmap §7 item 3; proposal §10, §17 q5) | not allowed; persisted school policy; separate permission; both (8.2) | **Undecided.** Safe default until approved: **all-required, no partial release** within a class or period. Separate from the per-card missing-subject override (REM-012), which stays as decided. Lead also confirms the two carve-outs in 8.2 (amendments; students added after release). |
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
| **PD-14** | Template assignment rules and mandatory/optional/configurable template sections (R2.1 work list; proposal §7, §17 q4) | | Proposal already specifies assignment by **class, level, branch or reporting period** with a school default; precedence class → level → branch → school is proposed in 7.3 and needs confirmation. Template configuration only, no free-form designer (proposal §14). |
| **PD-15** | Notification channels and events (roadmap §7 item 7): release, amendment, withdrawal; guardians only or students too | | Release → guardians via existing channel policy (current). Amendment/withdrawal/students: no default. |
| **PD-16** | Access to report history after a student graduates or leaves | keep / remove / time-limited | No default. |
| **PD-18** | May families see individual subject results (published mark sheets, via Grades) before the report card is released? (roadmap §7 item 3 partial release; proposal §10, §14) | keep; hide until report release; school policy (8.2) | **Undecided.** Today they can (1.4). The proposal's wording favours hiding, but that changes current, live behaviour of the Grades module and would be added to R2.2 scope; the lead decides. |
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
| TD-7 | Release concurrency | **Unresolved.** Proposed: per class/term advisory lock, shared in all source writers, exclusive in release, plus in-transaction fingerprint recheck (8.3). Alternatives listed in 8.3. Decided only after VR-7 |
| TD-8 | Class-PDF job identity | Tenant-scoped `ReportPdfJob` + namespaced BullMQ id (REM-009/011) |
| TD-9 | Audit | Log inside transactions to use the REM-077 outbox |
| TD-10 | Branding assets | Content-addressed immutable copies at freeze |
| TD-11 | Same-card pointer constraints | Composite FKs on `(ReportCard.id, pointer)` → `ReportCardRevision(reportCardId, id)` plus a deferred constraint trigger for status coherence (5.2); written in SQL if Prisma cannot express them |
| TD-12 | Fingerprint scope | Extend `sourceFingerprint` to the class-subject set and class-list membership, not only published sheets (1.2 gap) |

### 12.3 Unresolved technical questions and verification requirements

| # | Item |
|---|---|
| VR-2 | Has any school released report cards on the current module in a live environment? Determines urgency of interim guidance and backfill scope. |
| VR-3 | Run the read-only inventory (6.3 step 1) on representative tenants, including legacy `pdfUrl` / `emailSentAt` / `smsSentAt` values and rows with `snapshot IS NULL`. |
| VR-4 | Runtime-verify the class-PDF queue and worker against disposable Redis and storage (REM-013; not covered by CI). |
| VR-5 | Measure render time and PDF size for a full class at PD-5 sizes to size issued-PDF archiving and release batches. |
| VR-6 | Confirm Supabase storage supports the immutable archive path layout and retention controls needed by PD-13. |
| VR-7 | Prove the 8.3 protocol with two-connection PostgreSQL tests: (1) sheet reopen vs release; (2) sheet publish vs release; (3) **first-sheet creation** followed by publish vs release; (4) class-subject insertion/deletion vs release; (5) enrolment change vs release. Confirm every write path in the 8.3 table takes the shared lock (and that `createSheet` moves inside a transaction). Until these pass, REM-010 stays open and TD-7 undecided. |
| TQ-1 | Whether the review desk (R2.3) needs a per-class "batch submit" record in addition to per-revision actions. |
| TQ-2 | Whether the snapshot schema should move to `version: 2` to carry template/branding ids inside the JSON as well as in columns (redundant but self-describing). |

### 12.4 Decision gates and mapping to PR #98 §7

PR #98 §7 lists seven Report Cards product decisions; they are the proposal's §17 open questions (the proposal's "which grading patterns are already supported" is answered in 1.6). The PD items in 12.1 refine them; items without a §7 counterpart are classified by when they are needed so that none silently enlarges the R2.1 gate.

| PR #98 §7 decision | PD items | Gate |
|---|---|---|
| 1. Approval levels; whether assembled cards need approval beyond mark-sheet approval | PD-1 (PD-4 deferred) | **Required for R2.1 approval** |
| 2. Manual-only v1 or scheduled release | PD-2 | **Required for R2.1 approval** |
| 3. Partial class release and the policy/permission controlling it | PD-3, PD-18 | **Required for R2.1 approval** (safe default stands until decided) |
| 4. Required/optional sections; supported grading and assessment patterns | PD-6, PD-7 | **Required for R2.1 approval** |
| 5. Peak school size and batch expectations | PD-5 | **Required for R2.1 approval** (figures may be provisional; they size R2.2/R2.4 tests) |
| 6. Historical documents/records to migrate | PD-8 | **Required for R2.1 approval** as a policy; the tenant inventory is a pre-R2.2 migration gate |
| 7. Notification channels for release and amendments | PD-15 | **Required for R2.1 approval** |

| Additional item | Why it is not a §7 decision | Gate |
|---|---|---|
| PD-14 template assignment granularity | Named in the R2.1 *work* list ("template assignment rules"), not in §7 | Granularity recorded with R2.1; detailed design deferred to **R2.4** |
| PD-9 amendment and withdrawal rules | Detail of R2.2's "amendment creates a new revision" | **Before R2.2 implementation** |
| PD-10 effect of a sheet reopen after release | Detail of R2.2 revision behaviour | **Before R2.2 implementation** |
| PD-11 what families see for amended/withdrawn cards | Detail of R2.2 family history | **Before R2.2 implementation** |
| PD-17 class positions after an amendment | Detail of R2.2 snapshot semantics | **Before R2.2 implementation** |
| PD-4 separation of duties | Review-desk rule | **Deferred to R2.3** |
| PD-12 branch-level operation | Permission scoping for the review desk and release | **Deferred to R2.3** |
| PD-13 issued-PDF storage and retention | Document storage | **Deferred to R2.4** (R2.2 keeps the `ReportDocument` table in the model) |
| PD-16 access after a student leaves | Family-access follow-up; current behaviour continues meanwhile | **Deferred** (after R2.2; no current behaviour changes) |
| VR-2 to VR-7, TQ-1, TQ-2 | Verification, not product choice | **Technical verification**; VR-2/VR-3 are the pre-R2.2 migration gate, VR-7 gates the release path |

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
- Proposal *Report Cards & Academic Reporting System* (`multi_school_portal_report_cards_proposal(1).docx`), all sections
- `apps/api/src/modules/grades/` (`grades.policy.ts`, `grades-scope.ts`, `routes/grades-sheets.routes.ts`, `save-scores.usecase.ts`, `repositories/grades-sheets.repository.ts`), `classes/repositories/class.repository.impl.ts`, `sessions/services/term-rollover.ts`
