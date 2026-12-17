# Report Cards R2.3 — Owner-Approved Product and Technical Decisions

**Status:** Approved for R2.3 implementation  
**Decision date:** 2026-12-17  
**Applies to:** `feature/report-cards-r2.3` and its eventual integration into `feature/report-cards`  
**Decision authority:** Project owner  
**Review policy:** These decisions are the current implementation baseline. They may be revised by a later explicit owner decision; changes must be recorded here with date, rationale, and affected requirements.

This record resolves the open decision points identified in `REPORT_CARDS_R2_3_READINESS_INVENTORY.md`. The recommendations were accepted by the project owner. Developers must implement these decisions rather than reopening them during implementation unless source-code constraints make a decision infeasible; any such constraint must be reported with evidence before changing direction.

## 1. G1 — Returned revision correction

**Approved decision: Option B — freeze the returned revision and create a new revision for corrections.**

- A revision returned for correction remains immutable and retains its returned status and complete action history.
- The correction process creates revision N+1; it must not reopen or overwrite the returned revision.
- The one-open-revision constraint must be handled deliberately so a new correction revision can be created without mutating historical records.
- Add the minimum tenant-schema migration required for this behavior.
- Do not run live tenant migrations until the separate R0.2 fail-closed migration-runner gate is proven safe and the required rollout is explicitly approved.

**Reason:** Preserves revision history, auditability, and a reliable record of what was reviewed and returned.

## 2. PD-1 — Report-level approval workflow

**Approved decision: Option A — one report-level approval stage.**

- Use a single review/approval stage between submission and publication.
- The stage is performed by a user with the new `report_cards.review` permission.
- Claiming, reviewing, approving, and returning are actions within this one stage; they are not separate approval tiers.
- Default role-template grant: Principal receives `report_cards.review` at ALL scope. Other roles do not receive it by default. A school may explicitly grant it to a custom role through the supported permission-management process.
- Do not add multi-stage approval configuration in R2.3.
- Existing subject-sheet approval remains mandatory and is an upstream Grades workflow; it does not replace report-level approval.
- Amendments and position-recalculation-generated report revisions use the same report-level review and approval path.

**Reason:** Delivers a clear accountable approval gate without introducing an unnecessary configurable workflow engine.

## 3. PD-4 — Separation of duties

**Approved decision: school-configurable enforcement, defaulting to allow with an audit flag.**

- By default, a user who prepared/submitted a report may also review or approve it if they independently hold the required review permission.
- When the same user prepares/submits and approves, record an explicit separation-of-duties warning/flag in the audit trail and make it visible to authorized staff.
- Provide a school-level policy setting that can enforce strict separation and block self-approval.
- When strict separation is enabled, the submitter cannot claim, approve, or release their own submitted revision; the server must enforce this rule.
- The release operation must respect the same configured policy. No client-only enforcement.
- The policy setting and any override must be auditable.

**Reason:** Keeps smaller schools operational by default while allowing schools that require stronger controls to enforce them.

## 4. PD-12 — Branch-level workflow permissions

**Approved decision: Option A — no branch-level review or publication workflow in R2.3.**

- R2.3 review, approval, and publication remain school-wide operations.
- The default `report_cards.review` grant is ALL scope for Principal.
- Do not introduce BRANCH-scoped review, approval, or publication permissions in this phase.
- Branch Principals do not receive review or publish permissions by default.
- Existing branch-scoped viewing behavior remains subject to current server-side scope enforcement.
- Any later branch-level approval workflow requires a separate product decision and roadmap item.

**Reason:** Avoids introducing a second approval hierarchy before the school-wide lifecycle is stable.

## 5. G2 — Recall of a submitted report

**Approved decision: include recall before review is claimed.**

- The submitter may recall their submitted revision only while it is still unclaimed.
- Recall returns the work to an editable draft state under the lifecycle rules.
- Once a reviewer has claimed the revision, the submitter cannot recall it; the reviewer must return it through the formal correction path.
- Record the recall as an append-only action with actor, timestamp, and reason where required by the action contract.
- Enforce the rule server-side and test race conditions around claim-versus-recall.

## 6. G3 — Clarification during review

**Approved decision: include clarification as an auditable communication action without changing workflow status.**

- Authorized reviewers and submitters may exchange clarification requests/responses on the review record.
- Clarification does not itself submit, return, approve, release, or otherwise change the revision's lifecycle status.
- Record each clarification action append-only with actor and timestamp.
- Do not expose internal clarification or reviewer details through family-facing APIs.

## 7. PD-17 / G6 — Position recalculation

**Approved decision: Option A — position-recalculation-generated revisions follow the full R2.3 review path.**

- Position recalculation may create report-card revisions as already supported by the R2.2 behavior.
- Those revisions must be submitted, reviewed, approved, and released through the same report-level lifecycle as other report-card revisions.
- Do not add a special shorter approval path or silently apply recalculated positions during publication.
- Ensure recalculation cannot bypass the approved-revision publication gate.

**Reason:** Keeps all changes that affect a published report under one consistent review and audit model.

## 8. G4 — Review deadlines and overdue indicators

**Approved decision: Option A — no deadline or overdue workflow in R2.3.**

- Do not introduce configurable review due dates, SLA timers, reminders, or overdue states in this phase.
- The Report Desk may show deterministic age/elapsed-time information derived from timestamps, provided it is clearly informational and not represented as an SLA breach.
- Deadline management can be considered in a later roadmap item.

## 9. G5 — Publication endpoint

**Approved decision: retain the existing `POST /report-cards/publish` route for compatibility, but make it approval-gated.**

- Keep the endpoint and request contract where feasible.
- It must publish only a revision that has passed the R2.3 approval gate and satisfies the configured separation-of-duties policy.
- Remove every direct draft-to-released bypass from routes, use cases, services, domain transitions, and database guards.
- Update tests that previously relied on direct draft publication.
- No API path may publish an unapproved draft or returned revision.

## 10. G7 — Report Desk UI

**Approved decision: include a minimal staff-facing Report Desk UI in R2.3.**

- Deliver the queue, useful filters/counts, review workspace, and the actions required by the approved lifecycle.
- Keep the UI limited to R2.3 Report Desk requirements.
- Do not expand this into R2.4 Template Studio/PDF archive or broad frontend/API reconciliation.
- All permissions, tenant boundaries, and workflow transitions must be enforced by the API; hiding controls in the UI is not authorization.

## 11. G8 — Permission rollout and customised roles

**Approved decision: use a dry-run-first permission rollout and explicitly handle customised roles.**

- Add the new permission to the canonical permission definitions and default role templates as specified above.
- Before applying grants to existing schools, provide a dry-run/report showing which roles would change.
- Do not silently overwrite customised roles or assume `sync:school-roles` updates them.
- Preserve customised role definitions. Report which customised roles lack the new permission and require an explicit school/admin decision or supported opt-in grant.
- Make the rollout idempotent, auditable, and reversible where technically safe.
- Permission checks remain server-side and default-deny.

## 12. G9 — Prisma generation and migration environment

**Approved decision: validate schema changes and generate the Prisma client in an environment where the required Prisma engines can be downloaded or are already available.**

- Do not treat the current HTTP 403 engine-download failure as a successful validation or generation.
- Record the exact Prisma validation, client generation, migration-diff, and relevant test results from the working environment.
- Commit the generated artifacts only where the repository's established Prisma workflow requires them.
- A tenant schema migration is not permission to run it against live tenants.
- The separate R0.2 fail-closed migration-runner gate remains a hard production rollout prerequisite.

## 13. Future decision A — Approved revision becomes stale before publication

**Approved decision: allow an authorized reviewer to return an approved-but-unreleased revision for correction.**

- This action is available only before the revision has been released.
- The actor must hold the report review permission and the applicable server-enforced scope.
- A mandatory reason is required and recorded in the append-only action/audit history.
- The approved revision remains immutable; do not rewrite its content or erase its prior approval.
- The action invalidates the approval for publication and moves the workflow into the formal correction path.
- Correction creates revision N+1, linked to the stale approved revision. N+1 must be submitted, reviewed, approved, and released through the normal lifecycle.
- A released revision cannot use this path; any post-release correction must follow the existing amendment/revision policy.
- Add concurrency, authorization, audit atomicity, immutability, and publication-gate tests.

**Reason:** Prevents stale results from being published while preserving the exact record of what was previously approved.

## 14. Future decision B — Reviewer reassignment

**Approved decision: permit controlled reassignment by the Principal or an explicitly authorized review manager.**

- Reassignment is allowed only while a revision is under review and has not yet been approved, returned, or released.
- Only the Principal or a user with a dedicated, explicitly granted review-management/reassignment permission may reassign. Do not infer this authority from ordinary review permission alone.
- A mandatory reason and target reviewer are required.
- The target reviewer must be an eligible staff member with the required review permission and applicable scope.
- Record reassignment as an append-only action with the prior reviewer, new reviewer, actor, timestamp, and reason.
- Preserve the original claim event in history. Update the effective assignee without rewriting or deleting the earlier claim.
- After reassignment, only the effective assignee may approve or return the in-review revision, subject to the existing separation-of-duties policy.
- Prevent reassignment to the submitter when strict separation is enabled.
- Enforce authorization and transitions server-side; add tests for repeated reassignment, ineligible targets, concurrent actions, audit atomicity, and former-assignee access.

**Reason:** Provides an accountable recovery path when a reviewer is unavailable without granting unrestricted takeover rights to all reviewers.

## 15. Scope and integration controls

- Implementation stays on `feature/report-cards-r2.3`.
- The eventual phase PR target is `feature/report-cards`, the dedicated Report Cards integration branch.
- Do not target `refactor/modules` or `main`.
- Do not create a PR, merge, rebase, deploy, or run live tenant migrations without separate explicit approval.
- R2.4 Template Studio/PDF archive, general frontend/API reconciliation, scheduled release workers, unrelated modules, and the R0.2 migration-runner repair remain outside this R2.3 implementation scope.
- Preserve family API privacy: families see only released/current and permitted released history, never workflow statuses, reviewer identities, internal comments, or approval metadata.

## 16. Future review and amendment procedure

These decisions are approved for the current R2.3 implementation baseline, not permanently immutable product policy.

If a later review identifies a reason to change one:
1. Identify the decision number and the evidence or product requirement that has changed.
2. Propose the replacement behavior and its impact on data, permissions, APIs, UI, tests, and migrations.
3. Obtain explicit project-owner approval before implementation.
4. Update this document with the new decision, date, rationale, and superseded wording.
5. Keep the audit trail of the previous decision; do not silently rewrite history.

## 17. Implementation authorization

The project owner has approved the decisions in this record and authorized the developer to proceed with R2.3 implementation on `feature/report-cards-r2.3`, following the readiness inventory's sequenced plan and the scope controls above.

This authorization does **not** authorize PR creation, branch integration, merge, deployment, or live tenant migrations. Those remain separate approval points.
