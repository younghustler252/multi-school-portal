# 06 — Independent Review and Development Roadmap

| Field | Value |
|---|---|
| Repository | `younghustler252/multi-school-portal` |
| Planning baseline | `refactor/modules` at `fadad1b917e3c613688171a920102084c329fe27` |
| Review date | 2026-12-08 |
| Purpose | Independent synthesis of audit submissions, Report Cards proposal comparison, and sequenced implementation plan |
| Status | Proposed roadmap. Product decisions listed in section 7 remain open; no application changes are authorized by this document. |

## 1. Executive decision

The stabilization/reconciliation phase is complete. The next phase is **controlled product and release readiness work**, not another branch-reconciliation exercise.

The submitted audits identify real gaps, but they are not all runtime-verified. The backend's nine-point audit remains incomplete, and the database-enabled test evidence is inconsistent. The team can begin the first engineering work packages below, but must not treat this document as permission to merge unrelated draft features or skip acceptance checks.

**No P0 issue is established.** There are P1 release blockers and integrity risks that should be addressed before a first school is onboarded with live data:

- API build output must include the generated Prisma clients and the built API/worker must start.
- Existing-school migration failures must cause a non-zero result and must not silently leave tenants behind.
- Published report-card history must be preserved before the system allows amendments/regeneration in production.
- The Events/Payroll advisory-lock behavior must be reproduced and corrected if the reported Prisma adapter failure is confirmed.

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

**R0.2 — Make tenant migration application fail safely**

- Owner: Backend / database.
- Evidence: `apps/api/scripts/apply-migration-to-existing-schools.ts`.
- Work: non-zero final exit if any school fails; distinguish missing migration-tracking table from connection/permission errors; add a migration-run lock; emit per-school status; document recovery/retry.
- Acceptance: a forced failure on one tenant causes a non-zero exit and clear report; successful tenants are not re-applied; retry safely applies only pending migrations; concurrent runs cannot overlap.

**R0.3 — Add database-backed CI**

- Owner: DevOps / QA.
- Work: disposable PostgreSQL service/version; set a safe `TEST_DATABASE_URL`; run DB-gated suites; replay public and tenant migrations; run the 11 `scripts/db/verify-*.sh` checks or an explicitly approved subset; make results visible as skipped/passed/failed.
- Acceptance: CI reports the exact number of DB suites and tests; no hidden describe-level skips; migrations run from empty and populated disposable schemas; DB failures fail the job.

**R0.4 — Enforce the quality gate**

- Owner: Repository maintainer.
- Work: enable branch protection/rulesets for `main` and `refactor/modules`; require CI and review; remove `continue-on-error` from web and dependency-audit jobs after the current baseline is green; add CODEOWNERS and PR template; set Dependabot target branch deliberately.
- Acceptance: a failing required check blocks merge; PRs target the intended integration branch; no direct unreviewed merge to the shared development baseline.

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

### Phase 4 — Authentication and Google-login readiness

**R4.1 — Close current auth integrity gaps**

- Owner: Backend security.
- Work: review invitation email binding for every persona; make invite acceptance failure-atomic; test existing-account invite acceptance and lockout; decide MFA policy for platform administrators; define rate-limit behavior for shared school networks.
- Acceptance: a guardian/student record cannot be linked to an unintended email; partial failure leaves no half-linked identity/membership; tests cover all invite personas and failure points.

**R4.2 — Design provider identity before adding Google OAuth**

- Owner: Backend architect.
- Proposed model: a separate identity table keyed by provider issuer + provider subject, linked to the global User. Do not use email as the provider's immutable identifier. Preserve school membership as the only source of school access.
- Requirements: verified provider email; explicit account linking (never silently link solely because email matches); OAuth state/nonce/PKCE; fixed allowlisted callback; one-time short-lived handoff from central callback to school host; host-only session cookies; account recovery for password and provider identities.
- Acceptance: identity schema and flow design reviewed before migration; tests prove duplicate provider identities cannot attach to two users and school selection/membership remains enforced.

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

## 5. Recommended order and dependencies

| Order | Work package | Why this order |
|---:|---|---|
| 1 | R0.1 API/worker build | Cannot release if the production build is not runnable. |
| 2 | R0.2 tenant migration runner | Prevents silent partial schema rollout. |
| 3 | R0.3 database CI + R0.4 merge gates | Every subsequent fix needs trustworthy verification and controlled integration. |
| 4 | R1.1/R1.2 API contracts | Prevents building UI against obsolete routes and payloads. |
| 5 | R2.1 Report Cards Phase 0 design | Schema and workflow choices must be explicit before revision/version migrations. |
| 6 | R2.2 report history + R3.1 advisory lock verification | Protects academic and financial integrity. |
| 7 | R3.2 finance DB/HTTP suite | Proves the money-moving workflows on real infrastructure. |
| 8 | R2.3–R2.4 Report Desk, templates and publication | Builds on approved workflow and immutable history. |
| 9 | R4 auth/Google identity design | Current invite fixes first; provider login only after identity design. |
| 10 | R5 Analytics rebase and completion | Analytics is not on the baseline and should be rebased only after the current contract and registry changes are stable. |
| 11 | R6 UI/UX and teacher handover | Separate product workstreams, not prerequisites for core data-integrity gates. |
| 12 | R7 operations/docs/launch rehearsal | Complete before first production onboarding. |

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

These are genuine product decisions, not technical defaults to invent:

1. Report Cards: approval levels and whether assembled report cards need approval beyond mark-sheet approval.
2. Report Cards: manual release only for v1 or scheduled release after readiness is rechecked.
3. Report Cards: whether partial class release is permitted, and which policy/permission controls it.
4. Report Cards: required/optional report sections and supported grading/assessment patterns.
5. Report Cards: peak school size and report batch expectations.
6. Report Cards: which historical report documents/records must be migrated.
7. Report Cards: approved notification channels for release and amendments.
8. Google login: whether it is a v1 launch requirement or a later identity-provider milestone.
9. Analytics: whether school analytics is in the first launch scope, and whether platform analytics is required for v1.
10. Separate UI repository: archive, mine for selected components, or leave read-only.

## 8. Launch gates

Do not onboard a first school with live academic/financial data until all are true:

- API and worker production builds start from clean artifacts.
- Tenant migrations fail closed, are observable per school and have a rehearsed recovery process.
- Required CI runs PostgreSQL-backed tests and migration checks; no critical suites are silently skipped.
- Core page workflows have matching API contracts and browser/API integration coverage.
- Report-card revisions and historical template output are preserved.
- Finance posting, invoice payment, payroll and reconciliation concurrency controls pass real PostgreSQL tests.
- Tenant isolation, role/branch scopes and family report access have automated negative tests.
- Backups and restore are rehearsed; deployment/rollback and worker operations are documented.
- Open product decisions affecting live workflows are approved and reflected in server-side policy.

---

**Roadmap status:** ready for task decomposition, with the first four work packages (R0.1–R0.4) as the recommended starting sprint. This is not a declaration that all backend modules or runtime checks have passed.
