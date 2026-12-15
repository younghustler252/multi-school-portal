# 06 — Independent Review and Development Roadmap

| Field | Value |
|---|---|
| Repository | `younghustler252/multi-school-portal` |
| Planning baseline | `refactor/modules` at `fadad1b917e3c613688171a920102084c329fe27` (the audit baseline; section 9 records what changed after it) |
| Current integration baseline | `refactor/modules` at `b302df924a46d719676ff0c02e73f9a8e0aa73b6` (PR #100 merged 2026-12-10) |
| Last updated | 2026-12-15 |
| Review date | 2026-12-08 |
| Purpose | Independent synthesis of audit submissions, Report Cards proposal comparison, and sequenced implementation plan |
| Status | Proposed roadmap, updated 2026-12-15. R0.3 (database-backed CI) is complete; R0.4 (merge safeguards) is open and needs manual GitHub settings; R0.1 and R0.2 remain unresolved release gates. Product decisions listed in section 7 remain open; no application changes are authorized by this document. |

## 1. Executive decision

The stabilization/reconciliation phase is complete. The next phase is **controlled product and release readiness work**, not another branch-reconciliation exercise.

The submitted audits identify real gaps, but they are not all runtime-verified. The backend's nine-point audit remains incomplete. (When this review was first written the database-enabled test evidence was inconsistent; that is now historical, see section 9.) The team can begin the first engineering work packages below, but must not treat this document as permission to merge unrelated draft features or skip acceptance checks.

**No P0 issue is established.** There are P1 release blockers and integrity risks that should be addressed before a first school is onboarded with live data:

- API build output must include the generated Prisma clients and the built API/worker must start.
- Existing-school migration failures must cause a non-zero result and must not silently leave tenants behind.
- Published report-card history must be preserved before the system allows amendments/regeneration in production.
- Advisory-lock behavior: **Events is resolved** (the failure was reproduced by database-backed CI and corrected in PR #101, which reached `refactor/modules` through PR #100). **Payroll is not**: `lockStaff` and `lockLiability` still use `$queryRawUnsafe` for the same void-returning function and have not been verified against the real adapter (R3.1).

## 2. Independent review of submitted PRs

All three audit PRs remain open and unmerged. Their reports are evidence inputs, not accepted findings.

| PR | Review | Decision |
|---|---|---|
| [#95 Infrastructure and Architecture](https://github.com/younghustler252/multi-school-portal/pull/95) | Strong source review of database, auth, API routes, Analytics and report cards. Corrected its initial P0 inflation and reconciled route mismatch counts with #96. Some results are static or CI-log-derived; API was not started. Finance and other business modules were explicitly not reviewed in depth. | Retain as a useful architecture report. Verify P1 build and migration findings, then close the Report Cards proposal comparison in this central report. |
| [#96 Frontend Audit](https://github.com/younghustler252/multi-school-portal/pull/96) | Good method: 209 web call sites against 469 API routes, all mismatches listed, false positives reviewed, page consumers traced. Typecheck and 357 unit tests pass; lint has 62 warnings. No browser/API runtime check or request/response contract comparison. | Accept the static mismatch inventory as a starting point, not as a runtime test. Frontend/API contract reconciliation is a top roadmap item. |
| [#97 Master Index, CI and Documentation](https://github.com/younghustler252/multi-school-portal/pull/97) | Useful inventory and coverage tracker. Correctly finds 35 backend module directories. CI/dependency/secrets and top-level docs review are useful. Two corrections: the Report Cards proposal exists in the project Library and is available to this review; REM-002 is stale because baseline Enrolment BRANCH scope now filters by class branch. | Use its coverage index, but update the proposal status and stale remediation references when the audit reports are accepted. |

### Reconciled route mismatch count

PR #96 lists 39 flagged call sites after removing the repository tool's dynamic grades-sheet false positive. One more is a false positive: `GET feedback` resolves correctly against `GET /feedback`. The remaining result is **38 static mismatching call sites and 37 distinct method/path pairs** because the school-impersonation path is duplicated in two service files.

Of the 38, 31 are imported by a page consumer and seven have no page consumer found. “Imported by a page” is a source-level trace, not proof the UI path is visible or that the request is sent. Runtime behavior remains unverified.

## 3. Report Cards proposal comparison

Source of requirements: `multi_school_portal_report_cards_proposal(1).docx`, “Report Cards & Academic Reporting System.” The proposal requests approval of the product direction and Phase 0 discovery/design; its open questions are not approved implementation decisions.

| Product area | Proposal expectation | Baseline capability | Gap / decision |
|---|---|---|---|
| Reporting configuration | Reporting periods, grading scales, assessment structures/weights, rounding/display rules and required sections, reusing existing academic records | Grades has grading scales/schemes and class-subject mark sheets. Existing academic session, term, class and subject structures are reused. | **Partial.** Confirm which assessment weighting, rounding, absent/exempt/pending/incomplete and required-section policies are already supported. Do not add a parallel grading model. |
| Teacher results workspace | Assigned classes/subjects, class-level grid, bulk entry, autosave/save feedback, validation and completion progress | Backend mark-sheet score entry, submission and scoped access exist. | **Partial.** Current frontend contains legacy grade calls that do not match the sheet API. Verify the live teacher UI and align it to the sheet workflow. |
| Report Desk | Submission queue, review, return with reason, resubmission, revision tracking and approval queue | Mark sheets have draft/submitted/approved/published/locked/reopen transitions. Report cards themselves have draft/generated/published/sent states. | **Partial.** Mark-sheet approval is not the same as reviewing an assembled report with remarks and template. Decide whether the product requires a distinct report-card approval step and which roles perform it. |
| Revision integrity | Approved changes create a new revision, invalidate affected approval and preserve old approved/published versions | Report card snapshot stores result data, but unpublish returns the card to draft and regeneration can overwrite the snapshot. | **Missing; P1.** Add immutable report revisions and an amendment workflow before live academic records are issued. |
| Template Studio | Create/edit/duplicate/archive templates, assign by class/level/branch/period, preview and version templates; historical report retains its template version | Four built-in templates, school branding, custom letterhead (plan-gated), HTML preview and PDF rendering exist. | **Partial.** No full managed template editor or immutable template version is established. Current branding/template can affect later rendering of an old snapshot. |
| Publication | Approval distinct from publication; manual release first; all-required readiness by default; explicit partial-release policy; bulk result visibility; controlled amendments | Manual publish/unpublish, stale-source fingerprint, incomplete-publication permission and audit event, bulk outcomes, PDF queue and guardian notification exist. | **Partial.** No explicit ready-for-publication stage or scheduled release. `report_cards.publish_incomplete` is a privileged per-action override; decide whether partial release is also a persisted school policy. |
| Student/family access | Read-only, only released reports, PDF/download and historical periods | OWN scope restricts family access to linked children and published/sent cards; PDF path exists. | **Partial.** No immutable revision history. Frontend family paths `/report-cards/me` and `/report-cards/my-children` do not match the API surface and need contract alignment. |
| Audit and tenant safety | Server-side school/branch/class/subject/period checks; audit critical transitions and amendments | Server-side scope helpers, branch filtering, publish/unpublish audit events and family visibility checks exist. | **Mostly present, with verification gaps.** Class-PDF status lookup is not tenant/class-bound; class-PDF job IDs may collide across tenants; publication staleness check and write need concurrency verification. |
| Scale and recoverability | Background PDF/bulk processing with progress, retries and failure visibility | Class PDF queue, cache and status endpoint exist. | **Partial.** Verify tenant namespace on queue IDs, job retry behavior, worker recovery, and large-period performance. |

### Report Cards implementation sequence

1. **Phase 0 — product decisions and design:** approve the product direction, confirm approval roles, release mode, grading patterns, required sections, partial release policy, migration needs and notification channels. Produce workflow/state diagrams and a data migration plan before schema changes.
2. **Phase 1 — integrity foundation:** immutable report revisions, approval history, template version snapshots, controlled amendments, audit events and migration/backfill strategy.
3. **Phase 2 — workflow:** review queue, return-with-reason, resubmission, approval separation and readiness checks.
4. **Phase 3 — teacher workspace and contracts:** align frontend to grade sheets and report-card APIs; add class-level progress, validation and save feedback.
5. **Phase 4 — template and documents:** versioned template management, reproducible historical rendering, PDF queue tenant isolation and retry/recovery.
6. **Phase 5 — publication and family:** manual release, policy-controlled partial release, bulk progress and read-only family history.

Do not implement a drag-and-drop designer, bespoke school formulas, complex competency grading or scheduled release in the first slice unless explicitly approved. These are not prerequisites for the initial safe workflow.

## 4. Prioritized development roadmap

### Phase 0 — Release engineering and verification gates

<badge color="danger">P1 — before first live school</badge>

**R0.1 — Fix and prove the production API/worker build**

- Owner: Backend + DevOps.
- Evidence: PR #95 INF-01; `apps/api/package.json`, `apps/api/tsconfig.json`, Prisma generator outputs.
- Work: ensure generated clients are emitted/copied to the runtime path; add clean-build checks for API and worker; start both built processes against disposable services.
- Acceptance: clean checkout build succeeds with the repository's locked TypeScript version; emitted generated-client files exist; API and worker start successfully; CI runs this check.
- **Status (2026-12-10): OPEN — unresolved release gate.** PR #100 changed CI and the test script only; it did not change the API build and did not prove a clean production build or process start. Required proof: clean-artifact build, then API and worker process-start tests against disposable services.

**R0.2 — Make tenant migration application fail safely**

- Owner: Backend / database.
- Evidence: `apps/api/scripts/apply-migration-to-existing-schools.ts`.
- Work: non-zero final exit if any school fails; distinguish missing migration-tracking table from connection/permission errors; add a migration-run lock; emit per-school status; document recovery/retry.
- Acceptance: a forced failure on one tenant causes a non-zero exit and clear report; successful tenants are not re-applied; retry safely applies only pending migrations; concurrent runs cannot overlap.
- **Status (2026-12-10): OPEN — unresolved release gate.** PR #100 did not touch the migration runner and did not prove fail-closed behavior. Required proof: forced per-tenant migration failure (non-zero exit, clear report), retry, and concurrent-run tests.

**R0.3 — Add database-backed CI**

- Owner: DevOps / QA.
- **Status (2026-12-10): COMPLETE — delivered by PR #100** (merged into `refactor/modules` as `b302df924a46d719676ff0c02e73f9a8e0aa73b6`).
- Work: disposable PostgreSQL service/version; set a safe `TEST_DATABASE_URL`; run DB-gated suites; replay public and tenant migrations; run the 11 `scripts/db/verify-*.sh` checks or an explicitly approved subset; make results visible as skipped/passed/failed.
- Acceptance: CI reports the exact number of DB suites and tests; no hidden describe-level skips; migrations run from empty and populated disposable schemas; DB failures fail the job.
- **Evidence:** the `api` job runs PostgreSQL 16 and Redis, verifies that the database is the dedicated disposable `schoolos_test`, applies the public migrations, generates the Prisma clients and checks the committed clients for drift, typechecks, and runs the full API suite including the PostgreSQL-backed suites. PR run #454 (head `22a0059`) and push run #455 (`b302df9`) both concluded success. The independent reviewer read 2,140 API tests passed, 0 failed, 0 skipped from the CI log; job conclusions were also confirmed through the GitHub REST API. The `api` job has `timeout-minutes: 30`. The four database failures and the test-runner defect that blocked this (the `--test-force-exit` flag silently truncated test reports) were fixed in PR #101, which reached the baseline through #100.
- **Not shown by #100 and carried forward (these are not hidden by marking R0.3 complete):** the 11 `scripts/db/verify-*.sh` checks are not run in CI; the test suites create empty tenant schemas, so migration replay on a populated schema is not demonstrated (see R0.2 and the final proof in section 5); `web` and `audit` still use `continue-on-error: true` (see R0.4).

**R0.4 — Enforce the quality gate**

- Owner: Repository maintainer.
- **Status (2026-12-10): OPEN.** Workflow files and documents cannot enable branch protection. Verified on 2026-12-10 through the GitHub REST API: `protected` is `false` for both `main` and `refactor/modules`, and the repository rulesets list is empty. The merge gate must not be described as enforced until these settings are applied **and** re-verified.
- Work in the repository: remove `continue-on-error` from the `web` and `audit` jobs after their baselines are green; add CODEOWNERS and a pull-request template (neither exists today); set the Dependabot target branch deliberately.
- **Manual GitHub settings still required** (repository administrator; apply to **both** `refactor/modules` and `main`):
  - Require a pull request before merging; require at least one approving review; dismiss stale approvals when new commits are pushed; require Code Owner review once CODEOWNERS exists.
  - Require status checks to pass before merging and require branches to be up to date: the `api` job now; `web` and `audit` once `continue-on-error` is removed.
  - Block force pushes and block branch deletion.
  - Restrict who can push directly, and decide explicitly whether administrators may bypass the rules.
  - Decide the merge method (PR #100 was merged as a squash commit).
- Acceptance: a failing required check blocks merge; PRs target the intended integration branch; no direct unreviewed merge to the shared development baseline; the settings are re-read through the API or the repository settings page and recorded here with the date.

**R0.5 — Bounded tenant database pools**

- Owner: Backend + DevOps.
- **Status (2026-12-10): OPEN — scheduled (order 2 in section 5).** Source-confirmed design gap (PR #99); not load-tested or runtime-verified.
- Source finding: per-tenant Prisma pools are cached by schema in process-local maps; each tenant pool can hold up to five connections and the public pool up to 20. No bounded eviction policy was established in the source review.
- Work: implement bounded pool lifecycle, safe idle eviction, acquisition limits and metrics. Set a deployment-wide connection budget accounting for API replicas, workers, migrations and administration. Do not solve this by increasing pool sizes.
- Acceptance: tenant churn cannot grow pool count without bound; in-use work is not disconnected during eviction; pool count, total/idle/waiting connections, acquisition wait and errors are observable; multi-tenant tests verify isolation and safe eviction.
- Timing: address before onboarding more than a small pilot population; design and implementation can proceed alongside contract work.

**R0.6 — Bounded, idempotent all-school job orchestration**

- Owner: Backend.
- **Status (2026-12-10): OPEN — scheduled (order 2 in section 5, after R0.7).** Source-confirmed design gap (PR #99); not load-tested.
- Source finding: automation, audit-outbox and ledger-integrity jobs process schools sequentially; a slow tenant can delay later tenants.
- Work: paginate/keyset-scan the school registry; fan out tenant-scoped jobs with stable idempotency keys; use bounded concurrency tied to the database connection budget; persist checkpoints where needed; isolate failures and apply backpressure.
- Acceptance: a failed school does not block others; retries do not duplicate side effects; repeated scheduler ticks do not duplicate an occurrence; queue age, retries and per-school duration are observable; representative load tests prove the sweep completes within its service window.

**R0.7 — Deterministic worker startup and graceful shutdown**

- Owner: Backend + DevOps.
- **Status (2026-12-10): OPEN — scheduled (order 2 in section 5, before R0.6).** Source-confirmed gap (PR #99); not runtime-verified.
- Source finding: scheduler initialization is not awaited by the worker entry point; coordinated graceful shutdown was not established.
- Work: await scheduler registration and fail startup if required schedules cannot be registered; add idempotent SIGTERM/SIGINT shutdown to stop intake, drain or safely release in-flight work, close workers/queues/Redis/Prisma and flush telemetry within a bounded timeout.
- Acceptance: forced scheduler-registration failure prevents false healthy startup; shutdown closes resources within its deadline; restart tests prove unfinished jobs recover according to queue policy.

### Phase 1 — Frontend/API contract reconciliation

<badge color="warning">P2 — core workflow reliability</badge>

**R1.1 — Resolve the 38 static route mismatches**

- Owner: Frontend + API owners jointly.
- Work: for every call site, choose one outcome: migrate to current route, add a justified backend route, or delete the stale service/hook. Do not blindly recreate old endpoints when a newer workflow replaces them.
- First workflows: grade entry/submit/approve/publish; family report cards; fee invoice generation/payment/adjustment/defaulters; student import/deactivation; notifications; platform dashboard/users/school actions; school letterhead.
- Acceptance: every page-reachable call has a matching method/path; unused services are removed; request and response DTOs match; tests cover success, validation, permission denial and tenant boundaries.

**R1.2 — Verify the 168 path-matched calls' contracts**

- Owner: Frontend + API.
- Work: compare request bodies, query defaults/limits, response envelopes, pagination, error codes and permission keys. A path match is not contract parity.
- Acceptance: shared contracts or generated OpenAPI cover the agreed endpoints; frontend does not maintain divergent handwritten DTOs for the same contract without a documented reason.

**R1.3 — Make drift detectable in CI**

- Owner: API architecture / QA.
- Work: run `tools/audit-web-endpoints.py` in CI; add route/contract parity checks and a valid current OpenAPI 3.1 document.
- Acceptance: newly introduced unmatched calls or response-contract drift fail CI; `docs/swagger.yaml` is no longer presented as a current contract.

### Phase 2 — Report Cards & Academic Reporting

<badge color="danger">P1 — data integrity before live report issuance</badge>

> **Provisional scope.** Approval roles, manual versus scheduled release, partial class release, grading and assessment patterns, required sections, notification channels and migration of historical documents are **open product decisions** (section 7). R2.3 and R2.4 describe options to be confirmed by R2.1, not approved requirements. The one item treated as a firm technical requirement is preserving published history (R2.2).

**R2.1 — Approve Phase 0 design**

- Owner: Product owner + backend architect + frontend lead.
- Work: decide lifecycle, approval roles, manual/scheduled release, partial-release policy, grading patterns, required sections, template assignment rules, migration of existing cards and notification channels.
- Acceptance: approved product decisions, workflow diagrams, permission matrix, data model proposal and migration/backfill plan. No schema implementation before design approval.

**R2.2 — Preserve revisions and historical output**

- Owner: Backend.
- Work: immutable card revisions; retain result snapshot, remarks, template version and publication/approval metadata; amendment creates a new revision and re-review.
- Acceptance: changing an approved/published report never mutates the previous released version; family can view prior released versions; audit identifies actor, reason and before/after revision.

**R2.3 — Add Report Desk and approval separation**

- Owner: Backend + frontend.
- Work: queue counts/filters, reviewer view, return reason, resubmission and configurable approval steps. Decide whether mark-sheet approval is sufficient or whether assembled report cards require a separate approval.
- Acceptance: state transitions enforced server-side; unauthorized users cannot approve/publish; changes invalidate approval according to policy.

**R2.4 — Version templates and secure PDF jobs**

- Owner: Backend + frontend.
- Work: template version snapshots, class/level/branch/period assignment, tenant-namespaced job IDs, tenant/class-bound status polling, retry/recovery and load limits.
- Acceptance: old reports render identically after branding/template changes; identical content in two schools cannot share a job identity; status cannot reveal another school's job.

### Phase 3 — Finance integrity and real-database proof

<badge color="warning">P2 — prioritize money-moving and close controls</badge>

**R3.1 — Reproduce and resolve advisory-lock adapter behavior**

- Owner: Backend / database.
- Work: verify Events and Payroll lock calls on the exact Prisma 7.8 adapter-pg toolchain. If `void` deserialization is reproduced, use a supported execution path while preserving transaction-scoped lock semantics.
- Acceptance: real two-connection tests prove mutual exclusion and lock release on transaction completion; Events type-limit, pay-profile replacement and remittance workflows pass against PostgreSQL.
- **Status (2026-12-10): PARTLY DONE.** Events: reproduced by database-backed CI and fixed in PR #101 (`$executeRaw`, same transaction-scoped lock key), with a two-connection regression test that proves a second transaction waits, a different school is not blocked, and the lock is released on commit or rollback. Payroll: **still unverified and unchanged.** `lockStaff` and `lockLiability` use `$queryRawUnsafe`, and the payroll tests run on an in-memory world, so CI would not show a failure. First add a real PostgreSQL + adapter test that either reproduces the failure or shows none; fix only if reproduced.

**R3.2 — Complete finance DB/HTTP tests**

- Owner: Finance backend + QA.
- Priorities: payroll profile/remittance/run uniqueness; bank reconciliation sign-off/mutations; ledger posting/period close; fee invoice issue/payment/adjustment; credit/refund/reversal; gateway settlement; expense approvals and budgets.
- Acceptance: each critical invariant is tested against PostgreSQL with concurrent sessions where applicable; route middleware and tenant scope are tested through Express; provider-dependent paths have sandbox or recorded contract tests.

**R3.3 — Work through remaining integrity items from the remediation register**

Schedule after the release gates, grouped by dependency:
- Report Cards: REM-009, REM-010, REM-011.
- Graduation/entitlements: REM-015.
- Payments/settlements: REM-025, REM-027.
- Expenses/budgets: REM-033, REM-035, REM-036.
- Payroll/transfers: REM-040, REM-042, REM-046–REM-050.
- Bank reconciliation: REM-054–REM-058.
- Finance reports/settings: REM-059–REM-061.
- Plans/subscriptions: REM-063–REM-065, REM-072–REM-073.
- Automation: REM-087–REM-092.
- Audit/notifications/feedback: REM-077–REM-080, REM-082, REM-085, REM-096, REM-099, REM-106–REM-111.
- Webhooks/entitlements: REM-103–REM-105, REM-116.

Acceptance: every selected item has a source path, migration impact, regression test, owner and verified status. Do not duplicate already implemented fixes.

### Phase 4 — Authentication identity and invite integrity

<badge color="warning">R4 — launch-critical security work</badge>

The objective is a reliable global identity with school-scoped access, safe invitation onboarding, recoverable sessions and a provider-ready identity model. Preserve the existing global User + tenant Membership architecture. Do not redesign the authentication module wholesale.

#### R4.1 — Invitation, account and privileged-authentication integrity

**R4.1.1 — Invitation acceptance recovery design and boundary inventory**
- Owner: Backend security.
- Map every public-database and tenant-database write, transaction boundary, external side effect and failure point in invitation acceptance.
- Decide the recovery model before implementation: transaction/outbox/saga or explicit compensation where appropriate. Do not assume a distributed transaction exists across public and tenant databases.
- Preserve atomic single-use claiming, and make claim release/recovery ownership-safe so one failed attempt cannot undo another attempt's claim.
- Cover new and existing global users and every supported persona (staff, guardian and student where invitation is supported).
- Acceptance: a reviewed write/failure matrix and recovery design exists before implementation; each operation has an idempotency/retry or compensation rule.

**R4.1.2 — Implement recoverable invitation acceptance**
- Owner: Backend security.
- Implement the approved recovery model across user creation/update, persona linking, tenant Membership/role assignment, public UserSchool discovery link and refresh-session creation.
- Ensure an existing user's email verification state is not changed irreversibly by a failed acceptance.
- Keep welcome-email delivery and audit persistence from corrupting the core acceptance result; document their retry/observability behavior.
- Acceptance: failures injected after every meaningful write boundary leave a consistent recoverable state; retries succeed safely; duplicate/concurrent acceptance cannot create duplicate or orphaned membership.

**R4.1.3 — Invitation identity binding and persona regression coverage**
- Verify invite email binding for every supported persona and existing/new-account path.
- Verify host-school binding, expiry, revocation, single-use behavior, role delegation and account lockout interaction.
- Acceptance: no guardian/student/staff record can be linked to an unintended email or school; automated negative and positive tests cover all supported personas.

**R4.1.4 — Password-change access-token invalidation**
- Resolve the AUTH-03 policy: immediate invalidation after password reset/change versus acceptance of the remaining short access-token lifetime.
- Preferred launch posture: invalidate existing access tokens after a password reset/change, using a bounded and measurable validation strategy rather than an unbounded database query on every request.
- Acceptance: tests prove the chosen behavior for previously issued access tokens, refresh sessions and logout-all; cache consistency and failure behavior are documented.

**R4.1.5 — Authentication lifecycle regression suite**
Deliver this as separate, reviewable test packages rather than one large test-only PR:
- **R4.1.5a:** registration, login, school resolution and persona selection.
- **R4.1.5b:** refresh rotation/reuse, session revocation, logout-all and membership revalidation.
- **R4.1.5c:** OTP issuance/attempt/single-use, email verification and password recovery.
- **R4.1.5d:** invitation lifecycle, all supported personas, failure recovery and concurrent acceptance.
- **R4.1.5e:** impersonation-ticket exchange and tenant/session mismatch boundaries.
- Use PostgreSQL-backed tests wherever persistence, concurrency or tenant context is material. Tests for a feature should also land with that feature rather than waiting for this aggregate suite.
- Acceptance: critical lifecycle and security boundaries have repeatable automated coverage; test results and any unverified behavior are reported explicitly.

**R4.1.6 — Privileged-account MFA**
Deliver in three small implementation slices:
- **R4.1.6a — Policy and secure foundation:** finalize enforcement/bootstrap policy; design TOTP secret storage, enrollment state and audit events.
- **R4.1.6b — TOTP enrollment and challenge:** implement authenticator enrollment and verification; enforce MFA for platform administrators across every platform-admin authentication/session path.
- **R4.1.6c — Recovery and operations:** one-time recovery codes, protected recovery verification, safe recovery/disablement and audited break-glass procedure.
- Platform-administrator MFA is a launch priority. School-administrator MFA should be configurable/optional for the first release unless the product owner explicitly approves mandatory enforcement.
- Do not store plaintext TOTP secrets or reusable recovery codes; protect enrollment and recovery endpoints against brute force.
- Acceptance: platform-admin MFA cannot be bypassed through alternate login/session paths; recovery cannot silently weaken account ownership; tests cover enrollment, challenge, recovery, disablement and privileged routes.

**R4.1.7 — Rate-limit and lockout policy**
- Confirm production topology, trusted-proxy configuration and whether Redis-backed shared limiters are enabled.
- Define behavior for shared school networks, per-account distributed guessing, OTP abuse and Redis outage; reconcile the current route comments with the Redis-store implementation.
- Replace or mitigate account-wide lockout denial-of-service risk while retaining effective brute-force protection.
- Acceptance: policy and deployment configuration are documented; tests cover shared IPs, distributed attempts, Redis failure mode and account recovery.

#### R4.2 — Provider identity architecture (design before provider login)

**R4.2.1 — Provider identity data model and linking rules**
- Design a separate provider-identity table linked to global User; identify identities by provider issuer + subject, never email alone.
- Require verified provider email and explicit authenticated account linking. Never silently merge accounts because email strings match.
- Define unlinking constraints so users cannot remove their only usable sign-in method without completing a replacement/recovery step.
- Acceptance: schema and linking lifecycle design reviewed before migration; uniqueness prevents one provider identity attaching to multiple users.

**R4.2.2 — OAuth security and school-host handoff design**
- Specify OAuth state, nonce and PKCE; fixed allowlisted callbacks; one-time, short-lived central-to-school handoff; host-only session cookies; CSRF protections; replay prevention; and recovery for password/provider identities.
- Acceptance: sequence diagrams and threat cases cover callback validation, replay, host confusion, account linking and school membership resolution.

**R4.2.3 — Provider integration decision**
- Google login is not automatically a v1 requirement. Record a separate product decision before implementation.
- Acceptance: provider, launch scope, supported account types and rollout/rollback policy are explicitly approved. No provider login implementation is implied by completing the architecture design.

### Phase 5 — Analytics

**R5.1 — Rebase Analytics PR #85 only after the core baseline is stable**

- Owner: Analytics developer + API architect.
- Current state: PR #85 is a draft targeting `refactor/api`, not `refactor/modules`; it has conflicts in generated Prisma files and `tests/events/events.test.ts`. Its claimed 163 passing tests were not reproduced by the audit reports.
- Work: create a fresh branch from current `refactor/modules`; reapply/rebase only Analytics changes; regenerate Prisma clients rather than hand-merging generated output; resolve role/permission and entitlement drift; rerun all API and DB tests.
- Acceptance: clean merge base, no unrelated generated-client drift, migration replay passes, analytics tests pass on PostgreSQL, permission/plan registry sync is tested, query plans/load tests support agreed school sizes.
- Remaining scope after stages 1–3: platform analytics, admissions analytics if approved, performance/caching/security review, frontend dashboard, and explicit decision on scheduled reports/saved views/PDF exports.

Do not merge PR #85 in its current state.

### Phase 6 — Frontend product experience

- Keep PR #63 UI/UX redesign separate until API contracts and design scope are agreed.
- Keep PR #33 Teacher Handover separate; it depends on the teaching-assignment ownership model and must not be mixed into report-card or stabilization work.
- Compare `multi-school-portal-ui` with `apps/web` before copying anything. The separate repository has unique older files, but their product validity is not established.
- Acceptance: each frontend PR targets the correct branch, uses current API contracts and includes page-level tests for the changed workflow.

### Phase 7 — Operations, documentation and launch preparation

- Write a real operations runbook: deploy, rollback, backup, restore, migration rollout and incident handling.
- Add a complete environment-variable reference; separate local examples from production templates.
- Add a dedicated Events guide; correct `docs/README.md`, stale `CONTRIBUTING.md` instructions and outdated migration-map counts.
- Reconcile `docs/backend/needs-attention.md` and the 117-item remediation register with the current baseline.
- Verify hosting-provider backups, Redis authentication/TLS, worker graceful shutdown, health-check behavior and deployment topology.
- Acceptance: a new operator can deploy and restore a disposable environment from the documented process; the runbook has been rehearsed.

## 5. Execution order (authoritative)

This is the single execution order. The earlier orderings (the original table in this section, the table in section 10.3 and the list in section 11) were merged into this table and removed; their dependencies and rationale are kept in the "Why" column. Do not reconstruct a different order from earlier versions of this file.

| Order | Work | Status (2026-12-10) | Why this order |
|---:|---|---|---|
| 1 | **CI and merge safeguards:** R0.3 PostgreSQL-backed CI; R0.4 merge safeguards | R0.3 **complete** (PR #100). R0.4 **open** (manual GitHub settings) | Every later change needs reliable verification and controlled integration. |
| 2 | **Resource and worker foundations:** R0.5 bounded tenant pools, then R0.7 worker startup/shutdown, then R0.6 bounded job orchestration | Open, scheduled | Clearest scale-sensitive risks, to be addressed before tenant growth. A reliable worker lifecycle (R0.7) comes before distributing recurring work (R0.6), and all three must fit the connection budget. |
| 3 | **Report Cards design and revision integrity:** R2.1 product decisions and design; R2.2 immutable report history | Open; product decisions open | Approve workflow, roles, revision model and migration plan before any schema work. |
| 4 | **Finance DB/concurrency proof:** R3.1 (Events done, Payroll open), R3.2, selected verified R3.3 fixes | Open | Prove the money-moving workflows on real PostgreSQL. |
| 5 | **Report Cards delivery:** R2.3 Report Desk and approval separation; R2.4 templates, PDF and publication | Open; scope depends on the product decisions | Builds on the approved workflow and immutable history. |
| 6 | **Auth identity and invite integrity:** R4.1.1–R4.1.7, then R4.2.1–R4.2.3 | Open; MFA included for platform administrators; Google login remains a separate product decision | Close invitation/account integrity and privileged-authentication risks before provider login; split implementation into reviewable packages. |
| 7 | **Analytics rebase:** R5.1 | Open | Rebase only after contract, registry, permission and entitlement drift are resolved. |
| 8 | **Comprehensive frontend/API reconciliation (Stage B, section 11):** includes R1.1 to R1.3 final pass | Late | Done once, after the planned backend route and DTO changes (Report Cards, Finance, Auth, Analytics) have landed. |
| 9 | **UI/UX and Teacher Handover (R6)** | Open | Separate product workstreams, built against the now-stable contracts. |
| 10 | **Final release proof:** clean build and process start (R0.1); tenant migration replay/upgrade on empty and existing schemas (R0.2); R7 capacity, security, backup and restore | Open | Repeat after code and schema freeze. An early green run is not final proof. |
| 11 | **Controlled pilot and staged onboarding** | Not started | Start with a bounded tenant count; expand only against measured capacity. |

Notes that apply to the whole table:

- **R0.1 and R0.2 are unresolved release gates.** Fix them earlier if they block development or deployment, but do not mark either verified before step 10 (section 10.4).
- **Stage A contract checks (section 11) run continuously from now**, including incremental drift detection (R1.3). They are not a separate step and do not replace step 8.
- R6 (UI/UX) and Teacher Handover stay separate workstreams (R6 is not a prerequisite for the integrity gates in steps 1 to 5).

## 6. Branch and PR rules for the implementation phase

- `refactor/modules` remains the integration source of truth.
- Developers create short-lived branches from the latest `refactor/modules` and target PRs back to it.
- `main` remains untouched until an explicit release decision.
- No force-push, broad refactor, or unrelated module changes in a task PR.
- One PR should implement one roadmap work package or a tightly coupled slice.
- Every PR must include: finding/roadmap IDs, changed behavior, migration/rollback notes, tests run, exact environment, and acceptance-criteria evidence.
- Do not merge PRs #95, #96, #97 or this roadmap PR automatically. Review and accept documentation submissions first.
- Keep Analytics #85, UI/UX #63 and Teacher Handover #33 separate until their dependencies are satisfied.

## 7. Product decisions still required

These are genuine product decisions, not technical defaults to invent. Work packages that depend on them (R2.1 to R2.4, R4.2, R5.1) stay provisional until the decision is recorded here, and nothing below may be implemented as an assumed requirement:

1. Report Cards: approval levels and whether assembled report cards need approval beyond mark-sheet approval.
2. Report Cards: manual release only for v1 or scheduled release after readiness is rechecked.
3. Report Cards: whether partial class release is permitted, and which policy/permission controls it.
4. Report Cards: required/optional report sections and supported grading/assessment patterns.
5. Report Cards: peak school size and report batch expectations.
6. Report Cards: which historical report documents/records must be migrated.
7. Report Cards: approved notification channels for release and amendments.
8. Authentication policy: platform-administrator MFA is required for launch; decide the initial school-administrator MFA enforcement setting before rollout (default: optional/configurable).
9. Google login: whether it is a v1 launch requirement or a later identity-provider milestone.
10. Analytics: whether school analytics is in the first launch scope, and whether platform analytics is required for v1.
11. Separate UI repository: archive, mine for selected components, or leave read-only.

## 8. Launch gates

Do not onboard a first school with live academic/financial data until all are true:

- API and worker production builds start from clean artifacts.
- Tenant migrations fail closed, are observable per school and have a rehearsed recovery process.
- Required CI runs PostgreSQL-backed tests and migration checks; no critical suites are silently skipped. (Delivered by R0.3; it becomes a *required* gate only when R0.4 is applied and verified.)
- Core page workflows have matching API contracts and browser/API integration coverage.
- Report-card revisions and historical template output are preserved.
- Finance posting, invoice payment, payroll and reconciliation concurrency controls pass real PostgreSQL tests.
- Tenant isolation, role/branch scopes and family report access have automated negative tests.
- Backups and restore are rehearsed; deployment/rollback and worker operations are documented.
- Open product decisions affecting live workflows are approved and reflected in server-side policy.

---

**Roadmap status:** see section 9 for the current snapshot and section 5 for the single execution order.

## 9. Status snapshot — 2026-12-10

What changed after the audit baseline (`fadad1b`) and what did not. Findings in the audit reports describe the baseline; this table says where each Phase 0 item stands now.

| Item | Status | Evidence / note |
|---|---|---|
| R0.1 production API/worker build | **Open — release gate** | Not changed by PR #100. Needs a clean-artifact build and API and worker process-start tests. |
| R0.2 fail-closed tenant migrations | **Open — release gate** | Not changed by PR #100. Needs forced per-tenant failure, retry and concurrency tests. |
| R0.3 PostgreSQL-backed CI | **Complete** | PR #100 merged into `refactor/modules` as `b302df9`; CI runs #454 and #455 passed; 2,140 API tests passed, 0 failed, 0 skipped (count read from the CI log by the reviewer). Residual items are listed under R0.3. |
| R0.4 merge safeguards | **Open — manual settings** | `protected` is `false` on `main` and `refactor/modules`; rulesets list empty (read 2026-12-10). |
| R0.5 bounded tenant pools | **Open — scheduled** | Source-level finding; not load-tested. |
| R0.6 bounded job orchestration | **Open — scheduled** | Source-level finding; not load-tested. |
| R0.7 worker startup and shutdown | **Open — scheduled** | Source-level finding; not runtime-verified. |
| R3.1 advisory locks | **Partly done** | Events fixed and regression-tested (PR #101 via #100). Payroll unverified. |

Evidence limits that still apply: the backend nine-point audit is not complete for any module, no multi-school load or connection-exhaustion test has been run, and the 117-item remediation register has not been reconciled against current source.

## 10. Backend scalability audit — revised priorities and deferred backlog

This section holds the scalability rationale and the deferred backlog. It incorporates the source-level findings in PR #99 and does not claim that load tests or runtime verification have passed. **It no longer carries its own ordering:** the single execution order is in section 5, and the R0.3 to R0.7 work packages are defined once, in Phase 0 of section 4.

### 10.1 Sequencing principle

Separate continuous engineering foundations from final production proof. Do not delay all release engineering until the end: database-backed CI and merge safeguards must exist before feature work expands. Conversely, do not treat a build or migration replay performed before the remaining feature/schema work as final proof. Rerun clean builds, complete migration replay/upgrade and full release checks after code and schema freeze.

### 10.2 Immediate engineering foundations

R0.3 (PostgreSQL-backed CI, complete), R0.4 (merge safeguards, open), R0.5 (bounded tenant pools), R0.6 (bounded job orchestration) and R0.7 (worker startup and shutdown) are defined, with owners, status and acceptance criteria, in section 4 Phase 0. They are not repeated here so that there is one definition of each.

### 10.3 Implementation order

Superseded. The ordering that was kept in this subsection is now the table in section 5, which is the only execution order.

### 10.4 Build and migration work: fix early when needed, prove finally

- **R0.1 API/worker build:** investigate and fix the generated-client/runtime-output issue when it blocks development or deployment. The final acceptance test is a clean checkout build and successful API/worker start from clean artifacts after feature freeze.
- **R0.2 tenant migration runner:** correct silent per-school failure handling and unsafe retry/concurrency behavior before relying on tenant migrations. The final acceptance test is complete empty-schema and existing-tenant replay/upgrade after all planned schema changes are complete.
- Do not mark either package fully release-verified based on an early green run.

### 10.5 Deferred backlog — recorded, not forgotten

**Do during feature development when dependencies arise**
- Reconcile all 117 remediation-register entries against current source. Assign exactly one disposition: resolved in baseline, open/scheduled, product decision, superseded, duplicate or runtime verification required. Do not blindly reopen stale entries.
- Complete remaining partial backend module audits; add a dedicated Events module guide. Do not hold unrelated product work for documentation-only gaps.
- Verify and resolve finance remediation items individually, with migration impact, owner and regression evidence.
- Complete invitation/account-linking integrity work. Add Google OAuth only after identity design and a v1 scope decision.
- Rebase Analytics only after conflicts, generated Prisma drift, permission/entitlement drift and DB test evidence are addressed.
- Keep UI/UX and Teacher Handover separate until API and teaching-ownership dependencies are satisfied.

**Authentication capabilities deferred until after the initial school launch / completion of the current master roadmap**
- User-facing active-session/device inventory (list devices, last activity, revoke one session or all other sessions). Existing refresh-token families provide a foundation; this is a management experience, not a prerequisite for core session revocation.
- Expanded security notifications for new sign-ins, password/email changes, MFA changes, account recovery and suspicious activity. Keep essential audit events in R4.1; defer the notification product/workflow.
- Expanded authentication audit-log administration, search, retention controls and security-incident views. Preserve and verify existing AuthAuditService events in the launch work; defer the richer administrative experience.
- Mandatory MFA for school administrators. Initial scope is mandatory platform-admin MFA, with school-admin MFA configurable/optional unless a later product decision changes this.
- Actual Google/OIDC login integration and additional providers. R4.2 completes the identity architecture and security design only; provider implementation requires an explicit product decision and approved provider scope.

**Late hardening / pre-pilot**
- Redis authentication/TLS support and deployment configuration; shared rate limiting across API replicas; explicit limiter behavior during Redis outage and alerting.
- Separate liveness from readiness; expose worker/scheduler heartbeat, queue lag and dependency readiness.
- Reduce global request-body limits; use route-specific limits, explicit upload handling, timeouts and reverse-proxy limits. Preserve signed-webhook raw-body behavior.
- Complete deployment, rollback, backup/restore, incident and migration runbooks; rehearse recovery.
- Define realistic school-size profiles and service objectives; review high-volume pagination, N+1 patterns, indexes and query plans; use EXPLAIN (ANALYZE, BUFFERS) on representative PostgreSQL data.
- Run multi-school load/capacity tests covering concurrent users, connection pressure, large lists/reports, PDF generation and background queue throughput.
- Re-run tenant isolation, finance concurrency, report-card PDF isolation/recovery, clean builds and migration replay after feature/schema freeze.

**Product decision: timezone scope**
- Decide whether v1 is Nigeria-only or supports schools in multiple timezones.
- Keep Africa/Lagos as the default. If multi-country support is required, implement one school-clock abstraction using validated IANA timezone values consistently across finance, automation, reporting and period boundaries. Until then, do not claim full multi-timezone support.

**Explicit non-goals unless measured evidence or approved product demand changes the decision**
- Microservices decomposition.
- Database-per-school migration without demonstrated operational need.
- Distributed caching everywhere.
- Unbounded Promise.all or indiscriminate increases to pool/worker concurrency.
- Arbitrary drag-and-drop report designer, bespoke grading formulas or complex competency grading in the first slice.

### 10.6 Roadmap status

The roadmap includes the backend scalability findings and retains the deferred work. The current status of each foundation item is in section 9 and the execution order is in section 5. The backend audit remains source-level in places: no multi-school load test, connection-exhaustion test or full 117-item register reconciliation has yet been demonstrated.

## 11. Accepted sequencing decision — staged frontend/API reconciliation

**This is the accepted decision on where frontend/API reconciliation sits; it is already reflected in the order in section 5 (step 8).** The accepted decision is to move the full reconciliation until after the planned backend feature work, including Analytics. This avoids treating a moving API surface as though it were final and then repeating the same broad audit after every feature release.

### Stage A — Continuous contract checks (start immediately; not a full reconciliation)

Every feature work package must define and verify the contracts it introduces or changes:
- Agree route, HTTP method, request/response DTO, validation, authorization/permission and error semantics before or alongside implementation.
- Update the relevant frontend caller and backend contract documentation/tests as part of that feature's acceptance.
- Record known legacy mismatches that do not block the current work; do not expand each feature PR into a repository-wide route cleanup.
- Add or improve automated contract/drift checks incrementally where practical.

**Acceptance:** no feature is considered integrated if its own frontend callers rely on an obsolete route or incompatible payload. Existing unrelated mismatches remain tracked for the final pass.

### Stage B — Comprehensive frontend/API reconciliation (late; after Analytics and planned backend changes)

Perform one deliberate, repository-wide reconciliation after Report Cards, Finance, Authentication, Analytics and other planned backend route/DTO changes have landed:
- Enumerate all frontend API call sites and all backend routes.
- Reconcile methods, paths, query parameters, request/response DTOs, validation, error handling, permissions, role/branch/tenant scopes and pagination.
- Remove obsolete callers and dead contracts; identify backend endpoints with no intended frontend consumer.
- Verify end-to-end workflows with API/browser integration tests and document intentional exceptions.

**Acceptance:** every active frontend API call has a verified matching backend contract; intentional backend-only routes are documented; no unexplained route/DTO mismatch remains; critical workflows pass integration tests.

### Order

See section 5 (steps 1 to 11). Stage A runs continuously from now; Stage B is step 8.

This does not block feature-specific frontend work before Stage B. It requires only that each feature maintain its own contract correctness as it is built. The comprehensive pass is deliberately late so it is performed against the substantially complete API surface.
