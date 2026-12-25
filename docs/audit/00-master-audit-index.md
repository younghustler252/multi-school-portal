# 00 — Master Audit Index and Coverage Tracker

| | |
|---|---|
| Repository | `younghustler252/multi-school-portal` |
| Baseline | `refactor/modules` at `fadad1b` (merge of PR #94, 2026-12-06) |
| Maintained by | Audit coordinator / master reviewer |
| Last updated | 2026-12-10 (synchronized with PR #98 and PR #100; see the change log) |
| Mode | **Read-only audit.** This file and the reports under `docs/audit/` are the only changes. No application code, schema, migration or test was modified. No pull request was merged. |
| Not in this file | The consolidated backend synthesis and the roadmap. They are in PR #98 (`docs/audit/01-backend-audit.md` and `docs/audit/06-independent-review-and-roadmap.md`) and are linked from section 1. |

**How to use this file.** It is the single place that says what has been audited, by whom, with what evidence, what is still open and what nobody owns yet. It records **status and pointers**, not new findings: each finding lives in its owner's report and is only summarised here. Nothing below invents a finding or a test result. Where a report has not been submitted the status is **Pending**.

## 1. Workstreams and report registry

| # | Workstream | Owner | Report (common location `docs/audit/`) | Pull request / head | Status |
|---|---|---|---|---|---|
| 00 | Master index, coordination, repository-wide coverage | Coordinator | `00-master-audit-index.md` (this file) | this PR | Submitted for review |
| 01 | Backend audit: all 35 modules, including authentication, academic and finance modules | Dev 2 (full audit); source-level synthesis by the central reviewer | `01-backend-audit.md` | PR #98, `audit/central-review-roadmap` | **Partial.** A source-level backend synthesis has been **submitted in PR #98** (open, not merged). The full nine-point audit of every module and runtime verification are **not complete** (section 4) |
| 02 | Frontend audit (`apps/web`) | Dev 3 | `02-frontend-audit.md` | PR #96, `audit/frontend-report`, head `ddbd293` | Submitted, open, awaiting independent review (not merged) |
| 03 | Infrastructure and architecture: database, authentication architecture, API contracts, Analytics (PR #85) review, Report Cards implementation review | Dev 4 | `03-infrastructure-and-architecture-audit.md` | PR #95, `docs/infrastructure-audit`, head `94a68a4` | Submitted, open, awaiting independent review (not merged) |
| 04 | CI, dependency, secrets and configuration | Coordinator | `04-ci-dependency-secrets-audit.md` | this PR | Submitted for review |
| 05 | Documentation verification | Coordinator | `05-documentation-verification.md` | this PR | Submitted for review |
| 06 | Independent review and development roadmap | Central reviewer | `06-independent-review-and-roadmap.md` | PR #98, `audit/central-review-roadmap` | Submitted, open (not merged); direction accepted by the reviewer, execution order and status being updated in PR #98 |

**File-name convention.** `01`–`06` are reserved as above. If more reports are added, use the next free number and record them here. Reports must not overwrite each other.

**Common finding format (proposed, so findings can be merged without re-keying).** `ID | P0–P3 | confirmed/suspected/unverified | title | path:line | detail`. Existing prefixes: `F/U/W` (02), `INF/DB/AUTH/API/RC` (03), `CI/DEP/SEC/CFG` (04), `DOC/DG` (05). Proposed prefix for report 01: `BE-<MODULE>-NN`. Where a report separates the defect from its operational impact (as 03 does) the backend report should do the same.

## 2. Status legend

| Term | Meaning |
|---|---|
| **Submitted** | A report exists on GitHub as an open PR. It has not passed independent review. |
| **Pending** | No report exists. Nothing is recorded as audited. |
| **Partial** | Part of the area is evidenced in a submitted report; the remainder is listed as a gap. |
| **Mapped** | The area is inventoried (it exists, its size and documents are known). Mapping is not an audit. |
| **Source-reviewed** | Compared with source code by reading. Not run. |
| **Guide-reviewed (synthesis)** | A module guide exists and its behavior and gaps were summarized in the PR #98 backend synthesis. This is **not** the completed nine-point audit and nothing was run. |
| **Partial source review** | PR #98 records that the module guide itself says only part of the module (routes, repositories, schema or tests) was inspected. |
| **Not reviewed** | No module guide and no module-level review (a single targeted finding may exist). |
| **Runtime-verified** | Executed against a running system, with the command and environment recorded. |
| Static test count | Number of test files that import the module (`grep` over `apps/api/tests` and `apps/web`). **Not** a measure of workflow coverage and not a run result. |

## 3. Severity and status definitions in use

- The audit brief defines **P0** as "critical security, data-integrity or production-blocking issue", **P1** high-priority functional or architectural, **P2** important not blocking, **P3** improvement. Findings are **confirmed**, **suspected** or **unverified**.
- Reports 02 and 03 applied the narrower definitions in `docs/backend/BACKEND_REMEDIATION_REGISTER.md` ("Prioritization": P0 = confirmed cross-tenant exposure, privilege escalation, data corruption or production outage). See section 8 for the consequence.

## 4. Backend module coverage (35 modules in `apps/api/src/modules`)

Owner for every row: **Dev 2** (report 01). Report 01 status: **Partial** (source-level synthesis in PR #98; nine-point audit and runtime verification outstanding). "Cross-reviews" lists other submitted reports that touch the module. "Tests (static)" = number of test files importing the module, and the main test directory. "Guide" = file in `docs/backend/modules/` (the guides state their own verification status; see report 05).

| Module | Group | Guide | Tests (static) | Cross-reviews in submitted reports | Audit status |
|---|---|---|---|---|---|
| `attendance` | Academic | `attendance.md` | 6 (`attendance`) | 02: no finding recorded | Guide-reviewed (synthesis, PR #98 §3); nine-point audit and runtime outstanding |
| `classes` | Academic | `classes.md` | 6 (`classes`) | — | Partial source review (PR #98 §3); runtime and nine-point audit outstanding |
| `enrolment` | Academic | `enrolment.md` | 7 (`graduation`, `branch-scope`) | — | Guide-reviewed (synthesis, PR #98 §3); nine-point audit and runtime outstanding |
| `events` | Academic | **none** (see 05 DG-04) | 9 (`events`) | — | Not reviewed: no guide; only the advisory-lock finding (BE-03) is recorded, and Events is now fixed (PR #101 via #100) |
| `grades` | Academic / results | `grades.md` | 8 (`grades`) | 03 §7 (RC-*); 02 F01 (UI) | Guide-reviewed (synthesis, PR #98 §3); nine-point audit and runtime outstanding (also partial evidence in 03) |
| `guardians` | Academic | `guardians.md` | 3 (`guardians`) | — | Partial source review (PR #98 §3); runtime and nine-point audit outstanding |
| `report-cards` | Academic / results | `report-cards.md` | 8 (`report-cards`) | 03 §7 RC-01…RC-09; 02 F03 (UI) | Guide-reviewed (synthesis, PR #98 §3); nine-point audit and runtime outstanding (also partial evidence in 03) |
| `sessions` | Academic | `sessions.md` | 3 (`sessions`) | 03 DB-02 (term uniqueness) | Guide-reviewed (synthesis, PR #98 §3); nine-point audit and runtime outstanding |
| `staff` | Academic / people | `staff.md` | 5 (`staff`) | — | Partial source review (PR #98 §3); runtime and nine-point audit outstanding |
| `students` | Academic | `students.md` (+ `graduation-lifecycle.md`) | 11 (`students`, `graduation`) | 02 F05 (UI) | Partial source review (PR #98 §3); runtime and nine-point audit outstanding |
| `auth` | Identity | `auth.md` | 6 (`auth`) | 03 §4 AUTH-01…AUTH-12 | Guide-reviewed (synthesis, PR #98 §3); nine-point audit and runtime outstanding (also partial evidence in 03) |
| `roles` | Identity | `roles.md` | 1 (`roles`) | — | Guide-reviewed (synthesis, PR #98 §3); nine-point audit and runtime outstanding |
| `user` | Identity | `users.md` | 5 (`user`) | 02 F11 (observation) | Partial source review (PR #98 §3); runtime and nine-point audit outstanding |
| `school` | Platform | `school.md` | 9 (`school`, `automation`) | 03 §3 (provisioning, migrations) | Guide-reviewed (synthesis, PR #98 §3); nine-point audit and runtime outstanding |
| `school-settings` | Platform | `school-settings.md` | 4 (`settings`) | 02 F05 (letterhead call) | Guide-reviewed (synthesis, PR #98 §3); nine-point audit and runtime outstanding |
| `platform-settings` | Platform | `platform-settings.md` | 3 (`settings`, `audit`, `security`) | — | Guide-reviewed (synthesis, PR #98 §3); nine-point audit and runtime outstanding |
| `plans` | Platform billing | `plans.md` | 1 (`audit`) | — | Guide-reviewed (synthesis, PR #98 §3); nine-point audit and runtime outstanding |
| `subscriptions` | Platform billing | `subscriptions.md` | 6 (`subscriptions`) | — | Guide-reviewed (synthesis, PR #98 §3); nine-point audit and runtime outstanding |
| `webhooks` | Platform / integrations | `webhooks.md` | 4 (`webhooks`) | — | Guide-reviewed (synthesis, PR #98 §3); nine-point audit and runtime outstanding |
| `branches` | Platform | `branches.md` | 1 (`branches`) | — | Partial source review (PR #98 §3); runtime and nine-point audit outstanding |
| `audit` | Platform | `audit.md` | 5 (`audit`) | — | Guide-reviewed (synthesis, PR #98 §3); nine-point audit and runtime outstanding |
| `feedback` | Platform | `feedback.md` | 2 (`feedback`) | 02 F04 (UI) | Guide-reviewed (synthesis, PR #98 §3); nine-point audit and runtime outstanding |
| `automation` | Communication | `automation.md` | 3 (`automation`) | — | Guide-reviewed (synthesis, PR #98 §3); nine-point audit and runtime outstanding |
| `message-templates` | Communication | `message-templates.md` | 6 (`automation`, `settings`) | — | Guide-reviewed (synthesis, PR #98 §3); nine-point audit and runtime outstanding |
| `notifications` | Communication | `notifications.md` | 9 (`notifications`) | 02 F05 (UI) | Guide-reviewed (synthesis, PR #98 §3); nine-point audit and runtime outstanding |
| `fees` | Finance | `fees.md` | 8 (`finance`) | 02 F02 (UI) | Guide-reviewed (synthesis, PR #98 §3); nine-point audit and runtime outstanding |
| `payments` | Finance | `payments.md` | 8 (`finance`, `webhooks`) | — | Guide-reviewed (synthesis, PR #98 §3); nine-point audit and runtime outstanding |
| `gateway-settlements` | Finance | `gateway-settlements.md` | 1 (`finance`) | — | Guide-reviewed (synthesis, PR #98 §3); nine-point audit and runtime outstanding |
| `bank-reconciliation` | Finance | `bank-reconciliation.md` | 2 (`finance`) | — | Guide-reviewed (synthesis, PR #98 §3); nine-point audit and runtime outstanding |
| `finance-settings` | Finance | `finance-settings.md` | 2 (`finance`) | — | Guide-reviewed (synthesis, PR #98 §3); nine-point audit and runtime outstanding |
| `finance-reports` | Finance | `finance-reports.md` | 2 (`finance`) | — | Guide-reviewed (synthesis, PR #98 §3); nine-point audit and runtime outstanding |
| `ledger` | Finance | `ledger.md` | 13 (`finance`) | — | Guide-reviewed (synthesis, PR #98 §3); nine-point audit and runtime outstanding |
| `expenses` | Finance | `expenses.md` | 3 (`finance`) | — | Guide-reviewed (synthesis, PR #98 §3); nine-point audit and runtime outstanding |
| `payroll` | Finance | `payroll.md` | 4 (`finance`) | — | Guide-reviewed (synthesis, PR #98 §3); nine-point audit and runtime outstanding |
| `payroll-transfers` | Finance | `payroll-transfers.md` | 3 (`finance`, `webhooks`) | — | Guide-reviewed (synthesis, PR #98 §3); nine-point audit and runtime outstanding |

**Backend scope reminders for report 01** (from the instructions to Dev 2): the nine-point or twelve-point assessment for every module; reconcile the module count against this inventory (the repository has **35**; see 05 section 3.1); document exact test commands and results for database-disabled and database-enabled runs; explain test-count differences; document each failing suite individually; cross-reference every finding against `docs/backend/BACKEND_REMEDIATION_REGISTER.md` and flag regressions; separate confirmed vulnerabilities, defects, risks and unverified observations; document actual finance workflow coverage rather than file counts; do not fix anything.

**Coverage after PR #98:** 28 modules guide-reviewed (synthesis), 6 partial source review (branches, classes, guardians, staff, students, user), 1 not reviewed (`events`), **0 runtime-verified, 0 complete nine-point audits**. "Guide-reviewed" does not mean audited. Source for the classification: `docs/audit/01-backend-audit.md` §3 on PR #98.

## 5. Frontend coverage (`apps/web`; 18 features and 6 route groups)

Owner: **Dev 3** (report 02, **Submitted**). Method of report 02 (from its section 3): endpoint-level static comparison of all 209 web call sites with 469 backend routes, consumer tracing by name search, three local checks (typecheck, test, lint), and reading of auth/session code. **Not done by 02:** request/response contract comparison for path-matched endpoints (F10), runtime or browser checks, component-level review of each feature. A feature with "no finding recorded" means report 02 recorded none, **not** that it was reviewed in depth.

| Feature | Web test files (static) | Findings in 02 | Status |
|---|---|---|---|
| `attendance` | 2 | none recorded | Partial (endpoint level) |
| `auth` | 1 | §9.1 (read, unexercised) | Partial |
| `classes` | 0 | none recorded | Partial (endpoint level) |
| `enrolment` | 0 | none recorded | Partial (endpoint level) |
| `feedback` | 0 | F04 | Partial |
| `fees` | 2 | F02 | Partial |
| `grades` | 2 | F01 | Partial |
| `guardians` | 0 | none recorded | Partial (endpoint level) |
| `notifications` | 0 | F05 | Partial |
| `payments` | 2 | none recorded separately (see F02) | Partial |
| `plans` | 2 | none recorded | Partial (endpoint level) |
| `report-cards` | 0 | F03 (endpoint level only; product review out of scope, 02 §11) | Partial |
| `school` | 1 | F05 | Partial |
| `staff` | 2 | none recorded | Partial (endpoint level) |
| `students` | 0 | F05 | Partial |
| `subscriptions` | 2 | none recorded | Partial (endpoint level) |
| `super-admin` | 0 | F04 | Partial |
| `user` | 1 | F11 (observation) | Partial |

| Route group / area | Status |
|---|---|
| `(auth)`, `(dashboard)`, `(marketing)`, `(super-admin)`, `billing`, `onboarding`, `maintenance` | Partial: route guards and navigation read (02 §9.2); no browser test |
| `src/lib` (API client, route guard, access), `src/stores`, `src/proxy.ts` | Partial: auth/session read (02 §9.1); tenant/subdomain handling not separately reported |
| Web tests | 34 files / 357 cases (static); 357 pass per 02 and per CI. No component or end-to-end tests (02 F07) |
| `docs/frontend/*` | Covered by report 05 for index and link health only |

## 6. Cross-cutting and shared areas

| Area | Owner | Coverage in submitted reports | Status |
|---|---|---|---|
| Database: public and tenant schemas, 26 public + 47 tenant migrations, generated clients | Dev 4 | 03 §3: migrations replayed on PostgreSQL 16, schema compared, findings DB-01…DB-09 | Submitted (defaults and FK actions not compared) |
| Tenant resolution, tenant transaction, schema-per-school pools | Dev 4 | 03 §3 (DB-04), §4 | Partial |
| Authentication architecture, Google-login readiness, identity linking | Dev 4 | 03 §4 AUTH-01…AUTH-12 and "Google login readiness" | Submitted; the code-level review of `modules/auth` is part of report 01 |
| API contracts, `packages/contracts`, OpenAPI, drift detection | Dev 4 | 03 §5 API-01…API-04 | Submitted |
| Analytics: PR #85 vs the baseline | Dev 4 | 03 §6. No analytics code exists on the baseline | Submitted; PR #85 is not merged and not to be merged |
| Report Cards: implementation weaknesses | Dev 4 | 03 §7.2–7.3 (RC-01…RC-09) | Submitted |
| **Report Cards: comparison with the "Academic Reporting & Results Management" proposal** | Dev 4 / central reviewer | 03 RC-00; 02 §11 out of scope | **Compared in PR #98** (`06-independent-review-and-roadmap.md` §3, open, not merged). The proposal was not available to workstreams 01–05. The related product decisions remain **open** (roadmap §7); none is assumed |
| `apps/api/src/foundation` (access, entitlements, permission and role registries, sync) | Dev 4 or Dev 2 (to be confirmed) | Not evidenced beyond auth context | **Gap** (G-04) |
| `apps/api/src/infrastructure/*`: `database`, `middleware`, `jobs`, `pdf` | Dev 4 | 03: DB-04, AUTH-01, INF-08, INF-10, RC-06, RC-07 | Partial |
| `apps/api/src/infrastructure/*`: `mail`, `sms`, `storage`, `payments` (provider), `monitoring`, `notifications`, `verification`, `repository`, `docs` | Dev 4 | Not evidenced | **Gap** (G-04) |
| `apps/api/src/shared`, `config`, `container`, `app.ts`, `server.ts`, `worker.ts`, `routes/index.ts` | Dev 4 | 03: INF-08 to INF-10, INF-15 (app, worker); env validation not reported | Partial |
| Engineering infrastructure: build, CI, deployment | Dev 4 + Coordinator | 03 §8 INF-01…INF-15; 04 CI-01…CI-07 | Submitted |
| Dependencies, lockfile, Dependabot | Coordinator | 04 §4 (DEP-01…DEP-07); 03 INF-12, INF-13 | Submitted |
| Secrets in tracked files and history | Coordinator | 04 §5: none found (pattern-based; history of `refactor/modules` only) | Submitted |
| Configuration and deploy files | Coordinator | 04 §6 (CFG-01…CFG-04); `deploy/` files not reviewed line by line | Partial |
| Documentation (108 Markdown files) | Coordinator | 05 | Submitted (index, links, claims; module guides not certified) |
| `apps/api/scripts/*` | Unassigned | 03: `apply-migration-to-existing-schools` (DB-01), `backfill-migration-tracking` (DB-07), `backup-database` (INF-04). Not covered: `repair-schema-names`, `restore-database`, `sync-school-roles`, `seed-test-data`, `reset-test-database`, `generate-template`, `report-*` | **Gap** (G-05) |
| `apps/api/scripts/db/verify-*.sh` (11 scripts) | Unassigned | Referenced by the remediation register; not run in CI (03 INF-02). Not executed by any audit | **Gap** (G-06) |
| `docs/api-testing/*` (Postman collections and environment) | Unassigned | Not checked | **Gap** (G-07) |
| `tools/audit-web-endpoints.py` | Dev 3 / Dev 4 | Run by both; not in CI | Covered (use) |
| `apps/api/public` | Unassigned | Not checked | **Gap** (G-08) |
| Separate repository `multi-school-portal-ui` | Unassigned | See section 9 | **Gap** (G-09) |

## 7. Major confirmed findings recorded so far

Only findings that are **confirmed** in the owning report are listed, with a pointer. "Corroborated" means the coordinator independently re-checked the item for report 04. Severity is as assigned by the owning report. Nothing here has been runtime-verified unless stated.

| ID | Sev (as assigned) | Report | Title (short) | Note |
|---|---|---|---|---|
| INF-01 | P1 | 03 | Production API build omits the generated Prisma clients, so the built server is not expected to start | Scratch emit reported; built server not run. Structural cause consistent with the lockfile (04 §4.1). **Severity to be settled: see section 8** |
| DB-01 | P1 | 03 | Tenant migration failures exit as success; no lock | Defect confirmed; impact suspected |
| RC-01 | P1 | 03 | Report cards have no revision history; unpublish or regenerate destroys what a family saw | Confirmed by reading code |
| API-01 | P2 | 03 | 38 web call sites (37 distinct pairs) match no API route | Static only. Same set as 02 F01–F05 (39 flagged, 1 false positive) |
| F01–F05 | P2 | 02 | Grades, fees, report cards, platform admin and student/notification calls use removed routes or wrong methods | Static confirmed; runtime unverified; release impact for the owner to decide |
| INF-02 / CI-02 | P2 | 03 / 04 | 27 database test suites are skipped in CI | **Corroborated** (27 describe-level skips) — **Historical (baseline `fadad1b`). Resolved by PR #100** (`b302df9`): CI now runs PostgreSQL 16 + Redis and the database-backed suites (2,140 API tests passed, 0 skipped; count from the CI log read by the reviewer). |
| INF-03 / CI-01 | P2 | 03 / 04 | No branch protection on `main` or `refactor/modules` | **Corroborated** (REST `protected: false`) — **Re-checked 2026-12-10 through the REST API: still `protected: false` on `main` and `refactor/modules`; rulesets list empty. Still outstanding (R0.4); do not treat the merge gate as enforced until the GitHub settings are enabled and re-verified.** |
| INF-05 / CI-04 / F06 | P2 | 03 / 04 / 02 | Web and dependency-audit CI jobs are non-blocking | **Corroborated** |
| DB-02 | P2 | 03 | Term name uniqueness was dropped by a later migration; the code's duplicate fallback can no longer fire | Defect confirmed; impact suspected |
| AUTH-01…AUTH-06 | P2 | 03 | Global IP rate limit, lock reveals correct password, shared OTP limiter, invites not bound to record email, non-atomic invite acceptance, no MFA | Defect confirmed; impacts suspected. **Code-level confirmation belongs to report 01** |
| RC-02…RC-07 | P2 | 03 | No report-card approval or separation of duties, no template versioning, PDF rendering in the API process | Confirmed or suspected as stated there |
| DEP-01 | P2 | 04 | Dependabot alerts disabled for the repository | Confirmed (REST 403) |
| DOC-01, DOC-02, DOC-06 | P2 | 05 | Corrupted documentation index, stale `CONTRIBUTING.md` module note, known failing DB tests recorded only in a backlog file | Confirmed (document content) |
| SEC-01 | — | 04 | No committed secrets found (tracked files and history reachable from `refactor/modules`) | Pattern-based; limits stated in 04 §5.3 |
| — | — | — | **P0: none established in any submitted report** | Subject to the severity question in section 8 |

## 8. Reconciliation of reports: duplicates, inconsistencies, and decisions for the reviewer

| # | Item | Observation | Proposed handling |
|---|---|---|---|
| R-01 | **P0 definition differs from the brief** | The brief's P0 includes "production-blocking issue". Reports 02 and 03 use the remediation register's P0 (confirmed cross-tenant exposure, privilege escalation, data corruption or production outage). 03 placed INF-01 (build omits Prisma clients, server not expected to start) at P1 and states that is an extension of the register wording; it lowered it from P0 because nothing is deployed. 02 states that F01/F02 could be raised to P1 if the owner treats them as launch blockers. | The reviewer should decide which scale governs the final report. Under the brief's wording INF-01 is arguably P0. The coordinator has **not** changed any owner's severity. |
| R-02 | Duplicate findings | CI/branch protection (INF-03 = CI-01), database tests skipped (INF-02 = CI-02), non-blocking jobs (INF-05 = CI-04 = F06), `.env.example` (INF-11 = CFG-02), unused dependencies (INF-13 = DEP-04), report-card family calls (RC-05 ⊂ API-01 = F03), `apps/web/README.md` (F14 = DG-06). | Keep the owner's ID as canonical; later IDs cross-reference it. Do not count twice in totals. |
| R-03 | Counts that reconcile | API-01 "38 call sites, 37 distinct pairs" (03) equals "39 flagged, 1 false positive" (02). Web tests 357 in 34 files appear in 02, 03, CI and the static count. | None needed |
| R-04 | **Test counts that do not reconcile yet** | CI log per 03: 1,918 API tests passed (database tests skipped). `POST_STABILIZATION_BACKLOG.md` §7.3: reported total varied 1,918 / 1,905 / 1,883 between runs; per-file run gave 1,886 tests in 153 files. Static count of `it(`/`test(` lines: 1,761 in 153 files. **Totals of "1,906" and "2,121" and "five failing suites" were mentioned to the coordinator but appear in no report or repository document**; the backlog (§7.2) lists **seven** failing database suites. | Report 01 must state the exact command, environment, database and migration state for each total, and explain the differences. The coordinator did not run any test and cannot reproduce them. **Update 2026-12-10:** the varying totals were traced to `--test-force-exit` truncating test reports (a test-runner defect; the flag was removed in PR #101). Current CI evidence (PR #100, runs #454/#455): 2,140 passed, 0 failed, 0 skipped. |
| R-05 | Advisory-lock failures | Mentioned to the coordinator as reproduced findings. Not present in any report. Advisory locks exist in `payroll`, `events`, `payments` and `provision-schema.worker.ts` (source search); the remediation register mentions them in connection with fixes that were not run against PostgreSQL ("not run against Postgres here"). | Record as **unverified claim** until report 01 documents the reproduction with command and environment. Do not fix here. **Update 2026-12-10:** Events was reproduced by database-backed CI and fixed (PR #101, in the baseline through #100). Payroll's `lockStaff`/`lockLiability` remain unverified (roadmap R3.1). |
| R-06 | Module count | 35 modules, 35 guides (33 same name, `events` has no guide, `user` ↔ `users.md`, `graduation-lifecycle.md` has no module). `DOCUMENTATION_MIGRATION_MAP.md` says 34. "36" is not supported by the baseline. | Report 01 should reconcile and state what it counted (05 §3.1). |
| R-07 | Different ways of showing evidence | 02 uses CONFIRMED/SUSPECTED/UNVERIFIED with separate static and runtime columns. 03 uses Confirmed/Suspected/Unverified with a separate "operational impact" column. | Use the 03 layout (defect and impact separately) for report 01. |
| R-08 | Authentication is covered twice | 03 §4 reviews auth architecture; 01 will review the `auth`, `user` and `roles` code. | Report 01 should confirm or correct AUTH-01…AUTH-12 by ID rather than raise new IDs for the same behaviour. |
| R-09 | Report Cards covered three ways | 03 (implementation weaknesses), 02 (UI calls), 01 (module code, pending). | Same rule: cross-reference RC-* and F03. |
| R-10 | Who ran what | 03 ran no tests (read CI logs) and replayed migrations; 02 ran typecheck, tests and lint locally with `npm ci --ignore-scripts`; the coordinator ran none. | See section 9 |

## 9. Verification ledger

Every row says who ran it and where. "Reported" means taken from another report or from CI and **not reproduced by the coordinator**.

| Check | Command or source | Result | Real database | Migrations applied | External providers | Who / where |
|---|---|---|---|---|---|---|
| CI on baseline `fadad1b` — **historical** | GitHub Actions run (read through REST) | `api`, `web`, `audit` jobs: success | No PostgreSQL service (Redis only) | No | None called | Coordinator read the result. 03 reports run `47679363032`: API 1,918 passed, 0 failed |
| API tests, database-disabled — **historical** | `npm test -w apps/api` (CI) | Pass, with 27 database suites skipped (static count) | No | No | n/a | Reported (CI). Skipped count per run is not printed in CI (03 INF-02) |
| API tests, database-enabled — **historical (as of the audit)** | `TEST_DATABASE_URL=… npm test -w apps/api` | No result in any submitted report. Backlog §7.2 recorded seven failing suites from an earlier local run | — | — | — | Superseded by the row above |
| API tests, **current CI (PR #100)** | `npm test -w apps/api` in the `api` job: PostgreSQL 16 + Redis, dedicated `schoolos_test` database, public migrations, Prisma generation and drift check, API typecheck | PR run #454 (head `22a0059`) and push run #455 (`b302df9`): success. **2,140 passed, 0 failed, 0 skipped** (count read from the CI log by the reviewer; job conclusions confirmed through REST) | Yes (disposable CI service) | Public migrations applied by CI; tenant schemas created by the tests | Mocks/fakes only | Reported by the reviewer (PR #98 review, 2026-12-10); job results checked via REST |
| Migration replay | Applied all 26 public and 47 tenant migrations to empty PostgreSQL 16 | 36 and 86 tables; no drift in tables, columns, enums, declared indexes | Yes (disposable) | Yes | n/a | Reported by 03 |
| Web typecheck, tests, lint, build | `npm run typecheck/test/lint -w apps/web`; CI build | 0 type errors; 357/357 pass; lint 0 errors, 62 warnings; CI build success | No (unit tests with mocks) | No | None | Reported by 02 and CI |
| Web endpoint comparison | `tools/audit-web-endpoints.py` | 209 call sites, 469 routes, 40 flagged (39 confirmed by 02) | n/a | n/a | n/a | Run by 02 and 03 |
| Secrets scan | pattern search of tracked files and `git log -G` | None found | n/a | n/a | n/a | Coordinator (04 §5) |
| Lockfile analysis | read-only parse of `package-lock.json` | HTTPS npm registry only, all integrity hashes, 10 install-script packages | n/a | n/a | n/a | Coordinator (04 §4) |
| Branch protection, Dependabot alerts | GitHub REST | Not protected; alerts disabled. **Branch protection re-read 2026-12-10: `protected: false` on `main` and `refactor/modules`, rulesets list empty — still outstanding** | n/a | n/a | n/a | Coordinator (04 §3); re-checked by the PR #98/#97 update |
| Static test inventory | `find`, `grep` | 153 API test files, 1,761 `it(`/`test(` lines; 34 web files, 357 cases; 27 describe-level database skips; no `.only` | n/a | n/a | n/a | Coordinator (04 §7). **Static counts, not run results** |
| `npm audit` | not run by the coordinator | One low advisory (`minimatch`) per 03 INF-12 | n/a | n/a | n/a | Reported by 03; development dependencies not audited anywhere |
| API server start, HTTP, load, security tests | not run by anyone | **Unverified** | — | — | — | Outstanding |
| Provider integrations (Paystack, Brevo, Termii, Supabase, QoreID) | not exercised | **Unverified**; any tests use mocks or fakes | — | — | — | Outstanding |

**Environment limits that apply to the coordinator:** no `node_modules`, package installs refused, no PostgreSQL server, no Docker daemon. These limit the coordinator's own verification only; other developers' environments differ.

### Outstanding verification requirements

| # | Requirement | Needed environment | Owner (proposed) | Status 2026-12-10 |
|---|---|---|---|---|
| V-01 | API test run with a disposable PostgreSQL and migrations applied, with per-suite results for all failing suites, and exact commands | Network, PostgreSQL 16, `npm ci` | Dev 2 (report 01) | **Met in CI by PR #100** (PostgreSQL 16, migrations, exact totals). Per-suite output is in the CI log. |
| V-02 | Same run with the database disabled, with the skip count printed | `npm ci` | Dev 2 | **Met:** the current CI run reports 0 skipped. (The old skip count is historical.) |
| V-03 | Explanation of differing totals (R-04) | as above | Dev 2 | **Explained:** `--test-force-exit` truncated test reports (removed in PR #101). |
| V-04 | Reproduction of the advisory-lock failures reported to the coordinator (R-05) | PostgreSQL | Dev 2 | **Partly met:** Events reproduced and fixed (PR #101); Payroll still unverified (roadmap R3.1). |
| V-05 | Run of the 11 `scripts/db/verify-*.sh` scripts | PostgreSQL | Dev 2 or Dev 4 | **Outstanding:** the 11 `scripts/db/verify-*.sh` checks are not run in CI. |
| V-06 | Built API server start (INF-01 impact) and a request smoke test against a disposable database | Network, PostgreSQL | Dev 4 | **Outstanding** (roadmap R0.1). |
| V-07 | Runtime check of the 38 mismatching web calls and of path-matched contracts (F10) | Running API | Dev 3 | **Outstanding.** |
| V-08 | Second-opinion `npm audit` including development dependencies | Registry access | Coordinator or Dev 4 | **Outstanding.** |
| V-09 | Provider integration checks in sandbox mode | Provider sandbox accounts | Product owner decision | **Outstanding.** |

## 10. Coverage gaps and unassigned areas

| ID | Gap | Why it matters | Proposed owner (confirm) |
|---|---|---|---|
| G-01 | **Report 01 (backend, 35 modules) not submitted.** Every backend module is **Pending**. | Largest part of the system, including all finance and authentication modules | Dev 2 |
| G-02 | Finance workflow coverage: which business workflows (invoice, payment, allocation, refund, credit, reversal, period close, payroll run, salary transfer return, reconciliation) are actually tested, and how | File counts say little; finance has 10 modules and 46 module-to-test-file imports in total (one file can import several modules) | Dev 2 |
| G-03 | Cross-tenant isolation checks for every module that reads tenant data | The system is schema-per-school; the review so far covers connection and context, not each module's queries | Dev 2 (modules), Dev 4 (mechanism) |
| G-04 | `foundation` and the `infrastructure` folders `mail`, `sms`, `storage`, `payments` (provider), `monitoring`, `notifications`, `verification`, `repository`, `docs`; environment validation in `config/env.ts` | Not evidenced in report 03 | Dev 4 to confirm in scope or declare out of scope |
| G-05 | `apps/api/scripts`: `repair-schema-names`, `restore-database`, `sync-school-roles`, `seed-test-data`, `reset-test-database` (safety guards), `generate-template`, `report-*` | Operational scripts that touch every school schema | Dev 4 |
| G-06 | Execution of the 11 `scripts/db/verify-*.sh` concurrency checks | They are the only concurrency proofs and CI never runs them | Dev 2 / Dev 4 |
| G-07 | `docs/api-testing` Postman collections and environment accuracy | Used by `npm run test:local` | Coordinator, next pass |
| G-08 | `apps/api/public` static content and what is served | Not inspected | Coordinator, next pass |
| G-09 | Separate repository `multi-school-portal-ui` (see below) | Possible stale copy with unique content | Dev 3 |
| G-10 | **Report Cards proposal comparison** | The proposal has not reached any workstream (below) | Central reviewer to supply; Dev 4 to compare **Update 2026-12-10:** the comparison is in PR #98 (roadmap §3); the underlying product decisions remain open. |
| G-11 | Path-matched web endpoints: request/response/pagination/permission contracts (02 F10) | 02 covers path existence only | Dev 3 with a running API |
| G-12 | Per-feature component and hook review for the 18 web features | 02 covers endpoints and consumers | Dev 3 |
| G-13 | Cross-reference of every finding with `BACKEND_REMEDIATION_REGISTER.md`, and regression detection | Required of report 01; reports 02 and 03 cite the register's definitions only | Dev 2 |
| G-14 | Provider integrations, runtime security, load tests | Unverified by anyone | Reviewer decision |
| G-15 | `deploy/Caddyfile.example` and `verify-host-forwarding.sh` | Only existence reviewed | Coordinator, next pass |

### Report Cards proposal

The audit request refers to a "supplied Academic Reporting & Results Management proposal". On 2026-12-08 the coordinator checked: the repository (no matching file in `docs/`; also reported absent by 03 RC-00), and the claude.ai Project attached to this work (**0 documents and 0 files** listed). **The proposal was therefore not available**. Per the instruction, the comparison is recorded as **pending independent review** and is not blocking. Current behaviour is documented in 03 §7.2 and 02 §11 marks the product review as outside the frontend audit. No requirement from the proposal is assumed anywhere in this audit. To close G-10 the proposal needs to be added to the repository or Project, or pasted to the reviewer.

### Separate repository `multi-school-portal-ui`

Facts from comparing `multi-school-portal-ui/web/src` (branch `main`, last commit 2026-09-24 "feat: add frontend modules and improve portal experience") with `apps/web/src` on the baseline:

- The UI repository holds only a `web/` folder (about 400 files). It appears to be an earlier standalone copy of the web app.
- 82 files exist only in the monorepo, **29 exist only in the UI repository**, 132 files differ. `package.json` and `next.config.ts` differ.
- Files unique to the UI repository include role dashboards (`src/app/(dashboard)/{bursar,guardian,principal,school-admin,student,teacher}`), `src/lib/rbac.ts`, `src/lib/use-is-read-only.ts`, `src/types/roles.ts`, `src/middleware.ts` (the monorepo has `src/proxy.ts`), plan-management and subscription components and services, and `features/fees/components/pay-invoice-dialog.tsx`.
- Whether any of this is wanted, superseded or dead is **not assessed**. This is a read-only observation for gap G-09.

## 11. Open questions for the reviewer

1. Which severity scale governs the final report (R-01)?
2. Should "36 modules" and the other figures quoted to the coordinator (R-04, R-06) be traced to their author before report 01 is accepted?
3. ~~Where should the Report Cards proposal be placed so it can be compared (G-10)?~~ Answered by PR #98 (roadmap §3); the product decisions it lists stay open.
4. Is the `multi-school-portal-ui` repository to be archived, mined for unique files or ignored (G-09)?
5. Is `foundation` plus the remaining infrastructure folders in Dev 4's scope (G-04)?

## 12. Change log

| Date | Change |
|---|---|
| 2026-12-08 | Initial index, reports 04 and 05 added. 02 and 03 recorded as submitted. 01 recorded as pending. |
| 2026-12-10 | Synchronized with PR #98 and PR #100. Report 01 changed from Pending to **Partial** (source-level synthesis in PR #98; nine-point audit and runtime verification outstanding); report 06 registered; the 35-module table now distinguishes guide-reviewed (28), partial (6) and not reviewed (1), with 0 runtime-verified; baseline CI and database-test statements kept as **historical** and linked to the PR #100 evidence (2,140 API tests passed, 0 skipped); branch protection re-checked and still outstanding; verification requirements V-01 to V-09 given a status. |

Update rule: when a report is submitted, change its row in section 1, update the affected rows in sections 4–6, move or add findings in section 7, and re-run the reconciliation in section 8. Do not edit another workstream's report.
