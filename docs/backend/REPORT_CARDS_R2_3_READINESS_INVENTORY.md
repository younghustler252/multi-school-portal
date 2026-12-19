# Report Cards R2.3 (Report Desk): Readiness Inventory, Decision Gaps and Implementation Plan

First deliverable of `REPORT_CARDS_R2_3_REPORT_DESK_TASK.md`. Documentation only: no application code, schema, migration, test or package file was changed. Nothing was run against a database for this document; every statement below comes from reading the files named next to it.

**Branch:** `feature/report-cards-r2.3`, at `f0ea753` when I read it (R2.2 tip `3500ae5` plus the owner's two doc commits). `feature/report-cards` (`f050030`) is R2.2 `3500ae5` plus one doc commit, so both branches carry the same code.
**Integration target:** `feature/report-cards`, per `REPORT_CARDS_BRANCHING_STRATEGY.md`. No PR, merge, rebase or migration is part of this deliverable.

## 1. Summary

1. **Implementation cannot start yet.** PD-1, PD-4 and PD-12 are all unresolved in the repository (section 4). I found no recorded PD-1 decision, so under the task's own rule this is a stop at the decision deliverable.
2. **One conflict between the approved R2.2 code and the R2.3 task needs your ruling first** (G1, section 3): R2.2 reopens a `returned` revision to `draft` in place, but the task and the Phase 0 design require a returned revision to stay frozen and the correction to be a new revision.
3. **Eight further gaps are listed in section 5** (recall, clarification, "overdue" indicator, compatibility of `POST /report-cards/publish`, position-recalculation drafts, frontend scope, existing-school roles, Prisma generation).
4. R2.2 already provides most of the data layer the Desk needs (statuses, append-only actions, `step`, `contentHash`, invalidate, one-open-revision pointer, audit outbox). What is missing is every **service, route, permission and read model** for submit, claim, approve, return, correct and recall. None of them exists.

## 2. Source-backed inventory

### 2.1 What R2.2 gives the Desk

| Area | Finding | Source |
|---|---|---|
| Revision and action model | `ReportCardRevision` has `status`, `origin`, `basedOnRevisionId`, `contentHash`, `submittedById/At`, `approvedById/At`, `releasedById/At`; `ReportCardAction` has `action`, `step`, `actorId`, `reason`, `fromStatus`, `toStatus`, `contentHash`, `refersToActionId`. The action vocabulary already includes submit, claim, return, approve, invalidate, clarify, recall, correct_open | `prisma/tenant.prisma` L645-L735 |
| Status table | `draft -> submitted, released, discarded`; `submitted -> under_review, returned, draft`; `under_review -> returned, approved`; `returned -> draft`; `approved -> released, replaced`; `released -> superseded, withdrawn` | `domain/revision-lifecycle.ts` L26-L35 (mirrored by the DB guard trigger: draft moves by the `NOT IN ('submitted', 'released', 'discarded')` check, other moves by the transition list in `20261213090000_report_card_returned_is_open/migration.sql`, which adds `returned -> draft`) |
| Immutability, one open revision per card, append-only history, invalidate must name an approval | enforced by triggers and partial indexes (R2.2 Piece 1, tested) | migration `20261211090000` and `revision-integrity.db.test.ts` |
| Lifecycle service | The only writer of revisions: `saveDraft`, `saveRemarks`, `amend`, `withdraw`, `releaseDrafts`, `createPositionDrafts`. Each runs in one tenant transaction, locks the card first, appends an action and writes the audit event into the outbox in the same transaction | `services/report-card-lifecycle.service.ts` |
| **No review operations exist** | There is no `submit`, `claim`, `approve`, `return`, `correct`, `recall` or `clarify` method, route, DTO or permission anywhere in `src`. Piece 3 states this: "The submit/review/approve transitions exist in the domain and DB but no service drives them until R2.3" | `docs/backend/REPORT_CARDS_R2_2_PIECE_3_IMPLEMENTATION_NOTE.md` L101 |
| Approval cannot be modelled beyond one step | `approvedById/approvedAt` are single columns; the per-step record is only `ReportCardAction.step`. There is **no approval-step configuration table or setting** | `tenant.prisma` L645-L735 |
| Settings precedent | School-level report-card policy is a column on `SchoolSettings` (`reportReopenPolicy`, CHECK constraint in the R2.2 migration, read by `ReportCardRevisionsRepository.reopenPolicy`) | `report-card-revisions.repository.ts` L98 |
| Audit outbox convention | Lifecycle methods call `auditService.log` inside the transaction; the service writes to the school's outbox when a tenant transaction is open | `audit.service.ts` L59-L65; `report-card-lifecycle.service.ts` (`audit()`) |

### 2.2 The temporary direct draft-to-released path, and every caller

The bypass exists at **four layers**; closing it means touching all four:

| Layer | Where |
|---|---|
| HTTP | `POST /report-cards/publish` (`report-card.routes.ts`, `report_cards.publish`) -> `PublishReportCardsUseCase.execute` -> `ReportCardReleaseService.release` (the use case is the only production caller) |
| Service | `ReportCardReleaseService.ownReason` requires `open.status === "draft"`; `ReportCardLifecycleService.releaseDrafts` does `assertMove(open.status, "released")` and writes action `release` with step `direct_release_temporary` |
| Domain table | `TRANSITIONS.draft` includes `released` (`revision-lifecycle.ts` L26) |
| Database | The guard trigger allows a draft to move to `released`: the check `OLD.status = 'draft' AND moved AND NEW.status NOT IN ('submitted', 'released', 'discarded')` (`20261213090000_report_card_returned_is_open/migration.sql`, the current definition of the guard function; same line in `20261211090000`). Removing it needs a **new tenant migration** that redefines the function |

Test callers that use direct release as their vehicle and will need rewriting to the approved path: `tests/report-cards/publish.test.ts`, `helpers.ts`, `lifecycle.db.test.ts`, `family-read.db.test.ts`, `source-fixture.ts`, plus the source-lock concurrency suites that release drafts. `AmendReportCardUseCase` is registered in the container but **has no HTTP route** (no `amend` in the routes or controller), so amendments today are service-only.

### 2.3 Permissions, scope and role templates

| Area | Finding | Source |
|---|---|---|
| Keys | `report_cards.view` (ALL, BRANCH, ASSIGNED, OWN), `generate` (ALL, ASSIGNED), `principal_remark` (ALL), `publish` (ALL, sensitive), `publish_incomplete` (ALL, sensitive). No review key exists | `report-cards.permissions.ts` |
| BRANCH today | Viewing only; `cardsViewWhere`/`mayViewClass` apply BRANCH through `class.branchId` and fail closed when the branch is unknown. `generate`, `principal_remark` and `publish` cannot be granted at BRANCH | `services/report-card-scope.ts` |
| ASSIGNED | Means the **class teacher** (`classLedBy` / `leadsClass`), not a subject teacher | `report-card-scope.ts`, `teaching-access` |
| Release scope | `ReportCardReleaseService.release` checks `access.can("report_cards.publish")` only; it has no per-card scope check because `publish` is ALL-only. Adding BRANCH to publish therefore needs a scope check inside the release service | `report-card-release.service.ts` L38-L41 |
| Role templates | Principal holds view, generate, principal_remark, publish, publish_incomplete (ALL); Teacher holds view and generate (ASSIGNED); Branch Principal, Bursar hold none; Student and Guardian hold view (OWN) | `foundation/role-templates.registry.ts` |
| Existing-school roles | `sync:school-roles` makes locked roles equal to the template, lets editable roles only **gain** missing keys, and **skips customised roles** (reports them). A new key therefore never reaches a customised role automatically | `foundation/sync-school-roles.ts` header |
| Baseline test | `tests/events/role-templates.baseline.json` records every template's grants and will change with any new key | file |
| Branch-scope convention elsewhere | `access.branchScope(key)` and `access.canActInBranch(key, branchId)` (attendance, classes, staff, events); classes returns not found for an out-of-branch id, and the report-card HTTP test already expects 404, not 403, for another branch | `access.service.ts` L87-L96, `class-branch.ts`, `report-cards.http.db.test.ts` |

### 2.4 Read side and frontend

| Area | Finding |
|---|---|
| Existing read use cases | `ListReportCardsUseCase`, `GetReportCardUseCase`, `ClassOverviewUseCase` (counts only `noCard/draft/published/stale`, per class), `ReportCardHistoryUseCase`. There is no queue, no multi-class overview, no reviewer filter and no review-state count. Staleness is already derived from the source fingerprint |
| Family surface | Hand-listed allowlists in `services/family-projection.ts`; family routes read only `releasedRevisionId` (R2.2 Piece 4, tested). Review actions and reviewer ids are not in any allowlist |
| Web | `apps/web/src/features/report-cards/services/report-card.api.ts` calls routes that do not exist (`POST /report-cards/bulk`, `/bulk-status/:jobId`, `/me`, `/my-children`, `/:id/send`, `PUT /:id`), which is the known contract drift (design 11.1, "R1.1 / Stage B"). Report-card pages: `school/report-cards`, `teaching/report-cards`, `family/report-cards`. Nothing exists for a Desk |
| Grades | Sheet approval is the constant `REQUIRE_APPROVAL = true` (`grades/domain/sheet.policy.ts` L14). The Desk must reuse it and build no marks workspace |

### 2.5 Environment limits that affect R2.3

1. `npm run prisma:generate:tenant` and `prisma validate` fail here with HTTP 403 (engine download). **Any `tenant.prisma` change (for example an approval-step or separation-of-duties setting) would need a regenerated client that I cannot produce in this environment.** Before such a piece starts I need either an environment that can run Prisma, or your agreement on how the generated client is produced.
2. The R0.2 fail-closed tenant migration gate is still unproven. R2.3 will add at least one tenant migration (the guard trigger change), so R2.3 inherits the same hard live-rollout blocker. I am not working on R0.2.
3. CI does not run for this branch without a PR.

## 3. Conflict that needs a ruling before design is final

**G1. `returned` revisions: reopen in place (as built) or frozen with a new correction revision (as specified).**

- Task 4.3 and 6.6 and design 2.2 rule 2: a returned revision is "frozen and terminal"; the correction is a new revision n+1 with `basedOnRevisionId = n`, `origin = correction`.
- What R2.2 built, at the owner's Piece 3 instruction ("`returned` revisions must have a coherent reopen/resubmit path"): `returned` is an **open** status (one-open-per-card index and pointer check include it) and `returned -> draft` is the only way out, reopening the **same** revision with `contentHash` cleared (`20261213090000_report_card_returned_is_open/migration.sql` header comment and transition list; Piece 3 implementation note, the migration paragraph and the transition table).
- The two cannot both hold. With `returned` open and unique per card, revision n+1 cannot be created while n is returned, and n cannot leave the open set because `returned` has no exit except `draft`.

| Option | What changes | Cost |
|---|---|---|
| A. Keep R2.2 as built: the correction is the same revision reopened to draft | The R2.3 task wording (4.3, 6.6) is amended. Return history lives in actions; content hash is cleared and recomputed at resubmission | No migration. The returned content is edited in place, so only the action rows preserve what the reviewer saw |
| B. Follow the design: returned stays frozen and a new revision n+1 is opened | New tenant migration: add `returned -> replaced` (or `discarded`) to the guard trigger, remove or keep `returned -> draft`, adjust the open-index and pointer rules; service sets n to `replaced` when it opens n+1 | Needs Prisma-free SQL only, but is a second R2.3 migration under the unproven R0.2 gate. Gives the reviewer a true n versus n+1 comparison |

**Recommendation: B**, because the owner's task 6.6 and the design both require that a frozen returned revision is never mutated and the reviewer can compare n and n+1. This is a recommendation, not a decision.
**Question for you:** is a returned revision reopened in place (A) or frozen and corrected as revision n+1 (B)?

## 4. Gated product decisions

### PD-1: approval steps and approvers

**Recorded state.** I searched `docs/`, the code and the git history. The only PD-1 text is Phase 0 design 12.1: "**No default proposed for roles or levels.**" Design 12.4 lists PD-1 as required for R2.1 approval, but **no document records an outcome**. The task says the "R2.2 workflow model" is approved; that approves the states, actions and the fact that the model "supports one or several steps; it does not assume either" (design 2.2 rule 9). It does not record a step count, step names or approvers. There is also no storage for a step configuration (section 2.1). Under task 3 this is the "recorded decision is incomplete" case: stop at the decision deliverable.

| Option | Meaning | Consequences |
|---|---|---|
| (a) Mark-sheet approval only | The report goes from submission to approval by whoever releases | The Desk has no review queue; contradicts the task's claim, approve and return capabilities |
| (b) One report-level review step | Submit, then one reviewer claims and approves or returns, then a separate release | Needs a `report_cards.review` key and role grants; no step table: the single step is recorded as `step = "review"` on each action |
| (c) Configurable steps | A school-defined ordered list of approval steps | Needs a step configuration model (schema change, which the environment cannot generate, section 2.5), an approver rule per step, and rules for which approvals are "effective" |

**Recommendation: (b)** for R2.3. It is the smallest model that delivers the Desk and leaves (c) possible later because actions already carry `step`. Not an approval.

**Questions for you:**
1. How many report-level approval steps, and may a school change that? (a, b or c)
2. Who may claim and approve: name the **roles** (the design deliberately lists none, and I will not infer approvers from job titles). Do you accept a new key `report_cards.review`, and which role templates should receive it?
3. Does mark-sheet approval stay mandatory (`REQUIRE_APPROVAL` constant) or become a school setting?
4. Do amendments and position-recalculation revisions (see G6) take the same review path, or a shorter one?
5. Who may submit: the holders of `report_cards.generate` within their scope (the design's proposal)?

### PD-4: separation of duties

**Recorded state.** Design 4.1 and 12.1: "Allow and record (no new rule invented); forbid only if the lead requires it", and "enforce separation only if the school enables it". Deferred to R2.3 and not yet confirmed.

| Option | Meaning |
|---|---|
| Allow | The preparer may approve their own revision; no checks |
| Allow and flag | Allowed; the action is recorded with the fact that the approver is also the preparer |
| Forbid | Never allowed |
| Per-school choice | Allow-and-flag by default; a school setting forbids it |

**Recommendation:** per-school choice, default **allow and flag**. A new boolean on `SchoolSettings` (default false, so existing schools see no behaviour change), enforced in the lifecycle service at approve (and claim, if you want it) so it applies on every route. The preparer would be the user who created or submitted the revision.

**Questions for you:**
1. Is "allow and record, school-enforceable" the intended policy?
2. Which user is the "preparer": `createdById`, `submittedById`, or anyone who recorded generate, rebuild or remark on that revision?
3. Does it also cover **release** by the preparer (the design's PD-4 text asks "approve or release")?
4. Who may change the setting (for example `school_settings.manage`)?
5. When enforcement is on and a school has a single eligible approver, should it block the school or be overridable by an administrator?

### PD-12: branch-level operation

**Recorded state.** Design 12.1: "No default; today Branch Principal has no report-card permissions." Existing keys cannot be granted at BRANCH for generate, principal remark or publish (section 2.3).

| Option | Meaning | Consequences |
|---|---|---|
| (a) No branch operation | Review and release stay ALL; BRANCH remains view-only as today | No new scope code; Branch Principal stays read-only |
| (b) BRANCH for review and release | Branch staff claim, approve, return and release the classes of their branches; generate and submit stay ALL or ASSIGNED | Needs BRANCH added to the review and publish key definitions, a scope check inside the release service, and the all-required rule applied per class and term (already per class) |
| (c) BRANCH for all four steps | Adds generate and submit at BRANCH | Also changes `principal_remark` and generate scope code |

**Recommendation: (a)**, because the task says not to grant broader access by convenience. If you choose (b) or (c) I will use `access.branchScope` / `canActInBranch` through `class.branchId`, fail closed when a class has no branch, answer **404 for an out-of-branch id** (the existing report-card convention), and apply the same predicate to list, counts, detail, history and every mutation.

**Questions for you:**
1. Which of the four steps (generate/submit, claim/review, approve/return, release) may run at BRANCH, and for which roles?
2. How is school-wide oversight done: ALL-scope holders see every branch in the Desk, and may they act in every branch?
3. May a branch holder release a class of their branch when other branches of the same term are not ready (the first-release-per-period rule in design 8.2 is today all-required per class and term)?
4. Do `ASSIGNED` holders (class teachers) see review state only for their own class?

## 5. Further gaps (not product-policy, but they need your decision or confirmation)

| # | Gap | Proposed handling |
|---|---|---|
| G2 | **Recall.** Design 4.1 makes it "optional ... R2.3, with PD-4". DB allows `submitted -> draft`, so it is already possible | Confirm recall is wanted; who may recall (the submitter only?) and only before a claim. I recommend yes, submitter only, before claim |
| G3 | **Request clarification.** Design: optional comment action with no status change | Confirm whether to include it. Recommended: include (the `clarify` action exists), staff only, never exposed to families |
| G4 | **"Overdue" review indicator.** There is no persisted due date or threshold, and the task forbids inventing one | Without a decision, the Desk ships only indicators derivable from persisted state: unclaimed (submitted with no claim action), returned awaiting correction, stale source (existing fingerprint), incomplete required content (existing readiness blockers), approved awaiting release. "Overdue" waits for a due-date decision. Do you want a deadline field now? |
| G5 | **Compatibility of `POST /report-cards/publish`.** The web service still calls it | After approval, the route releases only `approved` revisions (it never releases a draft). A draft id returns a clear refusal. I will document this as the compatibility mapping. Confirm the route stays, and whether the response shape stays the same |
| G6 | **Position recalculation (PD-17) under review.** `createPositionDrafts` creates draft correction revisions, and release throws `REPORT_CARD_POSITION_RECONCILIATION_BLOCKED` if another student's open revision is not a draft. Once reviews exist, "open but not a draft" (submitted, under review, approved) will be common, so releasing an amendment would often block | Needs a rule: block (as today), or position-only revisions follow a shorter path, or positions are applied at release. This overlaps PD-1 question 4 |
| G7 | **Frontend scope.** The task asks for a staff-facing Desk but excludes general web/API reconciliation | I propose a minimal Desk UI as the last piece, built against new contracts in `packages/contracts`, touching no existing drifted service. Confirm this is in scope for R2.3 or deferred |
| G8 | **Existing-school roles.** `sync:school-roles` skips customised roles, so a new `report_cards.review` key will not reach them | I will add a planned, dry-run-first grant step and a report listing the customised roles that need a manual decision, and update the role-templates baseline. Confirm that approach, or tell me the policy for customised roles |
| G9 | **Prisma generation** (section 2.5) | Needed only if a schema change is chosen (PD-1 option c, the PD-4 setting). I will keep the plan schema-free where possible: PD-4 as a settings column is the likely exception |

## 6. Proposed implementation sequence

Pieces are small and each stops for review. Each piece will publish its scope, paths, acceptance tests and dependencies first, as the task requires. **Pieces 1-6 do not start until section 7 is answered.**

| Piece | Scope | Depends on | Main paths | Acceptance tests (from task section 6) |
|---|---|---|---|---|
| 0 | Record the decisions in this folder | Your answers | `docs/backend` | n/a |
| 1 | **Review lifecycle service** (domain + service only): submit (freeze, hash), claim, approve at the configured step, return with reason plus `invalidate` actions, correct (per G1), recall, clarify; PD-4 enforcement; each transition atomic with its action and audit event. No routes | PD-1, PD-4, G1-G3 | `domain/revision-lifecycle.ts`, `services/report-card-lifecycle.service.ts` (or a sibling service), repository additions, one tenant migration if G1=B or the PD-4 setting is chosen | 3, 4, 5, 6, 7, 8, 11 (real PostgreSQL) |
| 2 | **Permissions and scope:** `report_cards.review` (and any other approved key), scope functions, role templates, baseline JSON, existing-school grant step and report | PD-1 Q2, PD-12, G8 | `report-cards.permissions.ts`, `report-card-scope.ts`, `foundation/role-templates.registry.ts`, `tests/events/role-templates.baseline.json`, grant sync | 1, 2, 13 |
| 3 | **Review routes and DTOs** over the Piece 1 service, with scope on every mutation, plus family non-leak tests | Pieces 1, 2 | `routes`, `controllers`, `dtos`, `packages/contracts/src/report-cards.ts` | 2, 4, 12, 13 |
| 4 | **Release from approved and removal of the direct path:** release only accepts `approved`; the all-required, source-lock and fingerprint checks stay; new migration removes `draft -> released` from the DB guard; `/publish` compatibility per G5; rewrite the tests that used direct release; position-recalculation rule per G6 | Pieces 1-3, G5, G6 | `report-card-release.service.ts`, `report-card-lifecycle.service.ts`, `revision-lifecycle.ts`, new migration, `publish.test.ts`, lifecycle, family-read and source-lock tests | 9, 10, 11, 14 | **Status: implemented locally, awaiting owner review (see `REPORT_CARDS_R2_3_PIECE_4_IMPLEMENTATION_NOTE.md`).**
| 5 | **Desk read model:** overview counts and queue under the caller's scope (ALL, BRANCH, ASSIGNED), filters (period, branch, class, teacher, subject readiness, reviewer, status), the attention indicators allowed by G4, and the review workspace payload (revision, blockers, effective steps, action history, released history kept apart) | Pieces 2, 3 | new read use cases and repository queries, routes, contracts | 1, 2, 12 | **Status: implemented locally, awaiting owner review (see `REPORT_CARDS_R2_3_PIECE_5_IMPLEMENTATION_NOTE.md`).**
| 6 | **Minimal Desk UI** (only if G7 confirms) | Piece 5 | `apps/web/src/features/report-cards` (new files only), route and nav entries | web checks |
| 7 | **Final verification and handoff:** full API suite, report-card suites, typecheck, DB budget, local versus CI reported separately, Prisma checks reported as blocked unless actually run | all | `docs/backend` | 14 |

Ordering note: the direct path is removed in piece 4, after review exists (pieces 1-3), so there is never a moment when families cannot be released at all on this branch, and never a second route that lets a draft bypass review.

## 7. Questions requiring your decision

Please answer in this order; the first six block Piece 1.

1. **G1:** returned revision reopened in place (A) or frozen with a new revision n+1 (B)? I recommend B.
2. **PD-1:** step model (a, b or c), who claims and approves (named roles), key name `report_cards.review`, whether `REQUIRE_APPROVAL` stays a constant, and whether amendments use the same path. I recommend (b).
3. **PD-4:** allow-and-flag with a per-school enforcement setting (default off)? Define "preparer"; does it also cover release? Who owns the setting?
4. **PD-12:** which steps may run at BRANCH, for which roles, and how school-wide oversight works. I recommend (a), no branch operation in R2.3.
5. **G2, G3:** include recall and clarification? I recommend yes to both.
6. **G6:** rule for position-recalculation revisions once review exists.
7. **G4:** accept the deadline-free indicators now, deferring "overdue"?
8. **G5, G7, G8, G9:** confirm the `/publish` compatibility mapping, minimal Desk UI scope, customised-role approach, and how a Prisma-generated client will be produced if a schema change is approved.

## 8. Out-of-scope findings recorded separately (not fixed here)

| Finding | Owner / stage |
|---|---|
| Web `report-card.api.ts` calls routes that do not exist (`/bulk`, `/bulk-status`, `/me`, `/my-children`, `/:id/send`, `PUT /:id`) | Frontend/API reconciliation (design 11.1, Stage B) |
| `AmendReportCardUseCase` has no HTTP route; amendments are service-only | Surfaces in Piece 3 only if the amendment route is approved as part of the review path; otherwise the owner of the amendment API |
| Notification container defect F-1 (guardian notification after release) | Notifications owner |
| R0.2 fail-closed migration gate unproven | Hard rollout gate, owned separately |
| REM-009/011 PDF job tenant isolation | R2.4 |
| Local Prisma generate/validate blocked (HTTP 403) | Environment |

## 9. Status

Decisions approved (`REPORT_CARDS_R2_3_DECISIONS.md`) and implementation under way. Roadmap as of 2026-12-17, local evidence only, CI not run:

| Piece | Status |
|---|---|
| 0 Decisions recorded | Done (`f6c2e87` and earlier) |
| 1 Review lifecycle service | Done, `a9fdf77`, note `f838984` |
| 1b Stale-approved return (decision A) and reviewer reassignment (decision B) | Done, `3a0aa2e` |
| 2 Permissions and role templates (`report_cards.review`, `report_cards.review_manage`, Principal template, dry-run-first rollout and opt-in tool) | Done locally, commit recorded in the note; awaiting review |
| 3 Routes, DTOs, contracts, target-access resolution (review actions, return-approved, reassign, plus submit, correct, recall, clarify and the clarification read path; see the Piece 3 note) | Implemented locally; awaiting review |
| 4 Release only from approved, remove direct path, release-time SoD, stale check | Not started |
| 5 Desk read model | Not started |
| 6 Minimal Desk UI (if confirmed) | Not started |
| 7 Final verification and handoff | Not started |
