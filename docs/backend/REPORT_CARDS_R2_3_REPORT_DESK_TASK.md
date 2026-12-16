# Report Cards R2.3 — Report Desk: Implementation Task

**Status:** Owner-authorised to begin R2.3 planning and implementation preparation.  
**Branch:** `feature/report-cards-r2.3`  
**Base:** `feature/report-cards-r2.2` (R2.2 dependency; do not retarget or merge this branch independently).  
**Roadmap authority:** PR #98 and `docs/backend/REPORT_CARDS_PHASE0_DESIGN.md`.  
**Scope:** R2.3 Report Desk only. This task does not authorise PR creation, merge, rebase, production deployment, or live tenant migrations.

## 1. Objective

Deliver the report-level workflow and staff-facing Report Desk on top of the R2.2 revision model. The Desk must let authorised school staff monitor report readiness, submit report revisions for review, claim reviews, approve or return revisions with a reason, inspect revision history, and control the path to publication.

The Report Desk is a report-level workflow. It must reuse the existing Grades module for subject mark entry and subject-sheet approval. Do not build a second marks-entry workspace or duplicate Grades data.

## 2. Mandatory pre-implementation discovery

Before changing application code, inspect the live R2.2 branch and document the exact contracts and invariants this phase will consume:

- R2.2 revision and action models, lifecycle/release services, family projection, report-card routes, permissions, role templates, tenant migrations and tests.
- The current temporary direct draft-to-released compatibility path and every caller.
- Existing report-card frontend routes/components and current web/API contract drift. Do not silently expand this task into the separate frontend/API reconciliation workstream.
- Existing branch-scoped access patterns in other modules and the current `report_cards.view`, `report_cards.generate`, `report_cards.principal_remark`, and `report_cards.publish` permission semantics.
- Audit outbox conventions; every workflow action and state transition must be atomic with its audit/history action.

Produce a short source-backed inventory and a proposed implementation sequence in this task's follow-up document before implementation. Record unrelated defects separately; do not fix them here.

## 3. Product decisions that remain gated

The Phase 0 design explicitly defers PD-4 and PD-12 to R2.3. Do not silently treat a recommendation as owner approval.

### PD-4 — Separation of duties

The design's recommended default is to allow the creator to approve their own revision while recording that fact, with optional school-level enforcement of separation of duties. Confirm whether that remains the intended policy and define the configuration owner, default, enforcement point, and migration behaviour. Until confirmed, do not invent a new policy or hard-code a role-based prohibition.

### PD-12 — Branch-level operation

Define which branch-scoped roles may generate/submit, claim/review, approve/return, and release reports for their branch; how cross-branch and school-wide oversight works; and the exact `BRANCH` scope rules for list, detail, history and actions. Reuse the project's established branch-scope conventions. Do not grant broader access by convenience.

### PD-1 — Approval steps and approvers

Use the already approved R2.2 workflow model, but verify the authoritative recorded PD-1 decision and its exact approval-step configuration before implementing multi-step approval. Do not infer approvers from job titles or add approval levels that were not approved. If the recorded decision is incomplete, stop at the design/decision deliverable and request the missing owner decision.

For each unresolved decision, provide concise options, the recommended option, consequences and the exact question requiring owner approval. No application code dependent on an unresolved decision may be merged or treated as complete.

## 4. Required Report Desk capabilities

### 4.1 Desk overview and queue

Provide server-backed counts and filters for the proposal's report-level states:

- Expected / not started
- Draft
- Submitted
- Under review
- Returned
- Approved
- Ready for publication
- Published

Filters must cover reporting period, branch, class, teacher, subject/readiness context, reviewer and status where the underlying data supports them. Counts and result rows must be computed under the caller's permission scope; never fetch broad tenant data and filter it only in the browser.

Attention indicators should identify actionable conditions such as overdue/unclaimed reviews, returned work awaiting correction, stale source data, incomplete required content and approved work awaiting release. Define each indicator from persisted state or deterministic server-side derivation; do not invent arbitrary thresholds.

### 4.2 Review workspace

A reviewer must be able to inspect:

- Student/report identity and class/term context.
- Frozen revision content and its source/readiness information.
- Teacher and principal remarks.
- Required-section and missing-subject blockers.
- Current workflow state and effective approval steps.
- Append-only action history and prior released revision history, with clear separation between current draft and released family-visible content.

The review workspace must not expose drafts or internal workflow fields to family endpoints.

### 4.3 Workflow actions

Implement the approved state transitions using the R2.2 lifecycle service and append-only `ReportCardAction` records:

- Submit an eligible draft for review; freeze its content and record the content hash.
- Claim a submitted revision for review.
- Approve the claimed revision at the configured approval step.
- Return a submitted/under-review revision with a required reason; invalidate any effective approvals through appended `invalidate` actions.
- Open the next correction revision from a returned revision; never mutate the frozen returned revision.
- Request clarification as an append-only comment/action without changing status, if retained by the approved product decision.
- Recall a submission only where the approved policy permits it and before review has been claimed.
- Preserve the existing amendment/withdrawal rules from R2.2; amendments must follow the required review path.

Approval is not publication. No approval action may release a report. Publication remains a separate authorised action through `report_cards.publish` and the R2.2 release service, with all existing readiness, source-lock, transaction and all-required rules preserved.

### 4.4 Remove the temporary direct-release path

Replace the temporary direct draft-to-released compatibility path with the approved review-to-release lifecycle. Inventory every route and caller first. Do not leave an alternate route that allows an ordinary draft to bypass required review. Keep compatibility only where it cannot bypass the new workflow and where the existing frontend/API contract requires it; document any temporary compatibility mapping explicitly.

## 5. Permissions, branch scope and tenant safety

- Reuse existing permission keys where the approved design requires them; add new keys only where the owner-approved PD-1/PD-4/PD-12 design requires them.
- Update role templates and existing-school custom-role permission migration/seed behaviour for every new key. Do not update only the default role templates.
- Enforce `ALL`, `BRANCH`, `ASSIGNED` and `OWN` scopes server-side on every list, count, detail, history and mutation path.
- Family `OWN` scope continues to expose only released/current and permitted released history. No draft, submitted, under-review, returned, approved or internal review metadata may leak.
- Every workflow mutation and its append-only action/audit-outbox write must commit or roll back together.
- Keep all operations tenant-bound. No cross-tenant identifiers, queue state or reviewer data may be observable.

## 6. Verification and acceptance criteria

Add focused unit, integration, real-PostgreSQL and HTTP tests as appropriate. At minimum prove:

1. Queue counts and filters are correct under ALL, BRANCH and ASSIGNED scopes.
2. Cross-branch reads and actions are denied, including guessed identifiers.
3. Only eligible revisions can be submitted, claimed, approved, returned, recalled or corrected.
4. Invalid transitions are rejected without partial writes.
5. Return requires a reason and invalidates prior approvals append-only.
6. Frozen revision content cannot be edited; correction creates a new revision linked to its predecessor.
7. Multi-step approvals follow the exact approved PD-1 configuration and only effective approvals count.
8. PD-4 separation-of-duties behaviour follows the approved school policy, including the default and enforcement boundary.
9. Approval never releases; publication still requires the separate publish permission and passes the R2.2 source-freshness/locking checks.
10. A direct draft-to-release bypass is impossible through every HTTP route and service entry point.
11. Audit/action rows are atomic with the corresponding state change.
12. Family API responses never reveal workflow-only states, comments, reasons or reviewer identities.
13. Tenant isolation and role-template/custom-role migration behaviour are covered.
14. Existing R2.2 report-card tests remain green; run the relevant full API/web checks available in the environment and clearly distinguish local results from GitHub CI.

Do not claim CI, Prisma validation/generation, migration drift checks, or runtime integrations passed unless they were actually run and their results are independently recorded.

## 7. Explicit exclusions

Do not implement or pull forward:

- R2.4 Template Studio, template assignment/versioning UI, branding snapshots or issued-PDF archive.
- PDF archive retention or class-PDF worker tenant-isolation work owned by R2.4.
- Grading-scale, assessment-weighting, mark-entry or Grades workspace changes.
- General frontend/API reconciliation outside the Report Desk surfaces required by this phase.
- Scheduled release, asynchronous period-wide release or multi-tenant worker orchestration owned by R0.6/R0.7.
- R0.2 tenant migration-runner repair as part of this task. Keep it separately documented as a hard R2.2 production rollout gate.
- Unrelated audit, notification, attendance, finance or other module fixes.

If a necessary dependency is discovered, stop and document the exact blocker and owner rather than widening scope.

## 8. Delivery sequence and handoff

Work in small, reviewable pieces. Before each implementation piece, publish its scope, affected paths, acceptance tests and dependencies. After each piece, report the exact commit, changed-file inventory, tests actually run, limitations and any out-of-scope findings.

Do not open a PR, merge, rebase, deploy or run live tenant migrations without separate owner approval. The implementation branch must remain based on the R2.2 feature branch until the owner approves the integration strategy.

**First deliverable:** source-backed R2.3 readiness inventory, explicit PD-1/PD-4/PD-12 decision gaps, and a sequenced implementation plan. No application code changes until that deliverable is reviewed and the required product decisions are recorded.
