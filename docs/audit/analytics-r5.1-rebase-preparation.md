# Analytics R5.1: rebase preparation report (Part 1 of the staged Analytics work)

Issue: #108. Status: **preparation only**. No application code, schema, migration, generated client or test was changed, and PR #85, PR #107, R0.7 and R0.6 were not touched.

**Status clarification (read first).** The Analytics work has **not** been rebased or implemented. This is a static rebase-preparation report. The trial merge found five conflicts and was aborted; runtime checks and migration verification were not run. PR #85 must not be described as rebased, successfully merged or ready to merge. Implementation stays blocked until the roadmap prerequisites (R0.7 #107, R0.6, Report Cards, Finance, Authentication) are complete and the target branch has been refreshed.

**Agreed implementation plan (preserved unchanged).** Three separate PRs, in order: Part 1, Part 2, Part 3. Each part is reviewed and merged before the next part begins. Section 8 states the rules.

## 1. Exact SHAs (freshly inspected)

| Item | Value |
|---|---|
| Target `refactor/modules` HEAD (re-fetched immediately before writing) | `8aa9d7e5f0c9f9f7fe85ed3bf3f42c88ef83ad9f` (2026-12-11 15:05 +0100, "feat(database): bound tenant pool lifecycle (#102)") |
| PR #85 head (`checkpoint/dev-77174b8e6388`) | `f6fe16e5bd865b8b8953d25112c34644ee44effc` |
| Merge base of the two | `f38f4a70d079687478a671e4c81697408d3da6ef` (2026-11-20) |
| Distance | target is **174 commits ahead** of the merge base; PR #85 is **5 commits** ahead |
| PR #107 (R0.7) head, read-only reference | `d77945ba28e5bd9ed3e9dfedf1363fe2426d72dd`, based on target HEAD `8aa9d7e` |

PR #85 commits (oldest first):

| SHA | Subject | Part mapping |
|---|---|---|
| `899ec21d9bc58b760cdfc167f36ae1f1c1ec130b` | docs(analytics): architecture audit, metrics, entitlements and API contract proposals | docs |
| `19364692d9d6d59cdb29176ddc9384606cb73482` | docs(analytics): revision 2, owner decisions, verification findings, testing strategy | docs |
| `685db9e7784084b987d9f7ec7ffc62b19ac809c0` | feat(analytics): stage 1 foundation (module, capabilities endpoint, entitlements, permissions, timezone utilities and history) | Stage 1 |
| `fccc7f3361ea19b9f9555090e23499f000c24352` | feat(analytics): stage 2, basic school analytics (overview, students, enrolments, staff, attendance) | Stage 2 |
| `f6fe16e5bd865b8b8953d25112c34644ee44effc` | feat(analytics): stage 3, academics, finance and CSV exports | Stage 3 |

## 2. Verified facts vs assumptions vs checks not run

**Verified (commands in section 10):**
- PR #85 changes 71 files (51 added, 20 modified), +14,954/-6,359 lines; the generated public Prisma client accounts for 10,143 insertions and 6,357 deletions (`index.d.ts` alone is +9,897/-6,319).
- All 51 added paths are absent from target; none of the 31 Analytics-owned paths exists on target.
- A trial merge of PR #85 into target HEAD (`git merge --no-commit --no-ff`, aborted afterwards) produced **5 content conflicts**: four generated public-client files (`edge.js`, `index.d.ts`, `index.js`, `package.json`) and `apps/api/tests/events/events.test.ts`. Six more files auto-merged textually (section 5).
- Every relative import in the PR's added `.ts` files resolves against the target tree plus the PR's own additions (script in section 10). This is a path check only, not a compile.
- PR #107 and PR #85 touch **no common file**.
- PR #85 contains no web files, no tenant schema change and no HTTP-level test (no `supertest`/app bootstrap in `tests/analytics`).

**Assumptions (not verified):** that the PR #85 description's claim "templates unchanged" is the same claim as the docs line quoted in R-02 (the PR page body could not be extracted from rendered HTML); that nothing besides the files listed here consumes `School.timezone`; that production `AuditLog` contains the `school.updated` timezone entries the backfill reads.

**Checks NOT run (and why):** `npm ci`, `typecheck`, `npm test`, any PostgreSQL/Redis-backed suite, migration deploy, query plans. This task is read-only and the environment has no database or Redis. Section 9 says which become runnable and when.

## 3. Scope guard

Out of scope and untouched: application code, schema, migrations, generated clients, tests; PR #85 (not rebased, cherry-picked, merged, closed or retargeted); PR #107 / R0.7 and R0.6 (R0.6 = "bounded job orchestration" per `docs/backend/REPORT_CARDS_PHASE0_DESIGN.md` line 593; no R0.6 branch or PR was found among remote refs); Stage 4 Platform Analytics (the PR registers `platform.analytics.view` but implements no platform endpoint); frontend dashboard.

## 4. Complete changed-file inventory (71 of 71)

Legend: St = A(dded)/M(odified) vs merge base. Commit(s): 1/2/3 = stage commits, d = docs commits. Trial merge: `CONFLICT`, `auto-merge` (textual merge only, not a correctness claim), `add` (new path), `clean` (target did not change the file since the merge base). Dispositions: APPLICABLE, REGENERATE, ADAPT, REDESIGN, SUPERSEDED/DROP.


#### A. Analytics-owned module files (31 files)

| # | File | St | +/- | Commit(s) | Trial merge | Disposition |
|---|---|---|---|---|---|---|
| 1 | `apps/api/src/modules/analytics/analytics.container.ts` | A | +37/-0 | 1,2,3 | add | APPLICABLE (add-only, unverified) |
| 2 | `apps/api/src/modules/analytics/analytics.entitlement-defaults.ts` | A | +53/-0 | 1 | add | APPLICABLE (add-only, unverified) |
| 3 | `apps/api/src/modules/analytics/analytics.features.ts` | A | +37/-0 | 1 | add | APPLICABLE (add-only, unverified) |
| 4 | `apps/api/src/modules/analytics/analytics.permissions.ts` | A | +23/-0 | 1 | add | APPLICABLE (add-only, unverified) |
| 5 | `apps/api/src/modules/analytics/controllers/analytics.controller.ts` | A | +62/-0 | 1,2,3 | add | APPLICABLE, harden (R-08,R-09) |
| 6 | `apps/api/src/modules/analytics/domain/analytics-scope.ts` | A | +36/-0 | 1 | add | APPLICABLE (add-only, unverified) |
| 7 | `apps/api/src/modules/analytics/domain/analytics.errors.ts` | A | +25/-0 | 1 | add | APPLICABLE (add-only, unverified) |
| 8 | `apps/api/src/modules/analytics/domain/metrics.ts` | A | +91/-0 | 2,3 | add | APPLICABLE (add-only, unverified) |
| 9 | `apps/api/src/modules/analytics/domain/reporting-period.ts` | A | +146/-0 | 1 | add | APPLICABLE (add-only, unverified) |
| 10 | `apps/api/src/modules/analytics/domain/time-zone.ts` | A | +150/-0 | 1 | add | APPLICABLE (add-only, unverified) |
| 11 | `apps/api/src/modules/analytics/dtos/analytics.dto.ts` | A | +51/-0 | 1,3 | add | APPLICABLE (add-only, unverified) |
| 12 | `apps/api/src/modules/analytics/repositories/analytics-academics.repository.impl.ts` | A | +58/-0 | 3 | add | APPLICABLE (add-only, unverified) |
| 13 | `apps/api/src/modules/analytics/repositories/analytics-academics.repository.ts` | A | +24/-0 | 3 | add | APPLICABLE (add-only, unverified) |
| 14 | `apps/api/src/modules/analytics/repositories/analytics-finance.repository.impl.ts` | A | +74/-0 | 3 | add | APPLICABLE, verify (R-12,R-13) |
| 15 | `apps/api/src/modules/analytics/repositories/analytics-finance.repository.ts` | A | +20/-0 | 3 | add | APPLICABLE, verify (R-12,R-13) |
| 16 | `apps/api/src/modules/analytics/repositories/analytics-read.repository.impl.ts` | A | +136/-0 | 2 | add | APPLICABLE (add-only, unverified) |
| 17 | `apps/api/src/modules/analytics/repositories/analytics-read.repository.ts` | A | +40/-0 | 2 | add | APPLICABLE (add-only, unverified) |
| 18 | `apps/api/src/modules/analytics/repositories/timezone-history.repository.impl.ts` | A | +28/-0 | 1 | add | APPLICABLE (add-only, unverified) |
| 19 | `apps/api/src/modules/analytics/repositories/timezone-history.repository.ts` | A | +19/-0 | 1 | add | APPLICABLE (add-only, unverified) |
| 20 | `apps/api/src/modules/analytics/routes/analytics-guard.ts` | A | +21/-0 | 1 | add | APPLICABLE (add-only, unverified) |
| 21 | `apps/api/src/modules/analytics/routes/analytics.routes.ts` | A | +36/-0 | 1,2,3 | add | APPLICABLE, harden (R-08,R-09) |
| 22 | `apps/api/src/modules/analytics/services/analytics-access.service.ts` | A | +60/-0 | 1,2 | add | APPLICABLE (add-only, unverified) |
| 23 | `apps/api/src/modules/analytics/services/analytics-entitlements.service.ts` | A | +56/-0 | 1 | add | APPLICABLE (add-only, unverified) |
| 24 | `apps/api/src/modules/analytics/services/analytics-period.service.ts` | A | +49/-0 | 2 | add | APPLICABLE (add-only, unverified) |
| 25 | `apps/api/src/modules/analytics/services/school-timezone.service.ts` | A | +42/-0 | 1 | add | APPLICABLE (add-only, unverified) |
| 26 | `apps/api/src/modules/analytics/usecases/academics-analytics.usecase.ts` | A | +113/-0 | 3 | add | APPLICABLE (add-only, unverified) |
| 27 | `apps/api/src/modules/analytics/usecases/analytics-export.usecase.ts` | A | +133/-0 | 3 | add | APPLICABLE, harden (R-08,R-09) |
| 28 | `apps/api/src/modules/analytics/usecases/analytics-helpers.ts` | A | +19/-0 | 3 | add | APPLICABLE (add-only, unverified) |
| 29 | `apps/api/src/modules/analytics/usecases/finance-analytics.usecase.ts` | A | +130/-0 | 3 | add | APPLICABLE (add-only, unverified) |
| 30 | `apps/api/src/modules/analytics/usecases/get-capabilities.usecase.ts` | A | +63/-0 | 1,2,3 | add | APPLICABLE (add-only, unverified) |
| 31 | `apps/api/src/modules/analytics/usecases/school-analytics.usecases.ts` | A | +282/-0 | 2,3 | add | APPLICABLE (add-only, unverified) |

#### B. Prisma schema, migration and generated artifacts (8 files)

| # | File | St | +/- | Commit(s) | Trial merge | Disposition |
|---|---|---|---|---|---|---|
| 32 | `apps/api/prisma/migrations/20261121100000_school_timezone_history/migration.sql` | A | +71/-0 | 1,2 | add | APPLICABLE, gated (R-01) |
| 33 | `apps/api/prisma/public.prisma` | M | +19/-0 | 1 | clean | APPLICABLE (add-only, unverified) |
| 34 | `apps/api/src/generated/public/edge.js` | M | +54/-6 | 1 | CONFLICT | REGENERATE (discard PR copy) |
| 35 | `apps/api/src/generated/public/index-browser.js` | M | +50/-2 | 1 | auto-merge | REGENERATE (discard PR copy) |
| 36 | `apps/api/src/generated/public/index.d.ts` | M | +9897/-6319 | 1 | CONFLICT | REGENERATE (discard PR copy) |
| 37 | `apps/api/src/generated/public/index.js` | M | +54/-6 | 1 | CONFLICT | REGENERATE (discard PR copy) |
| 38 | `apps/api/src/generated/public/package.json` | M | +1/-1 | 1 | CONFLICT | REGENERATE (discard PR copy) |
| 39 | `apps/api/src/generated/public/schema.prisma` | M | +87/-23 | 1 | auto-merge | REGENERATE (discard PR copy) |

#### C. Shared contracts (3 files)

| # | File | St | +/- | Commit(s) | Trial merge | Disposition |
|---|---|---|---|---|---|---|
| 40 | `packages/contracts/src/analytics.ts` | A | +225/-0 | 1,2,3 | add | APPLICABLE (add-only, unverified) |
| 41 | `packages/contracts/src/errors.ts` | M | +3/-0 | 1 | clean | APPLICABLE (add-only, unverified) |
| 42 | `packages/contracts/src/index.ts` | M | +1/-0 | 1 | auto-merge | APPLICABLE (add-only, unverified) |

#### D. Foundation registries and role templates (4 files)

| # | File | St | +/- | Commit(s) | Trial merge | Disposition |
|---|---|---|---|---|---|---|
| 43 | `apps/api/src/foundation/features.registry.ts` | M | +4/-0 | 1 | clean | APPLICABLE (add-only, unverified) |
| 44 | `apps/api/src/foundation/permissions.registry.ts` | M | +2/-0 | 1 | clean | APPLICABLE (add-only, unverified) |
| 45 | `apps/api/src/foundation/role-templates.registry.ts` | M | +3/-0 | 2 | auto-merge | REDESIGN (clean text merge, unsafe semantics) |
| 46 | `apps/api/src/foundation/sync-registries.ts` | M | +4/-0 | 1 | clean | APPLICABLE (add-only, unverified) |

#### E. Container, routes and cross-module hooks (3 files)

| # | File | St | +/- | Commit(s) | Trial merge | Disposition |
|---|---|---|---|---|---|---|
| 47 | `apps/api/src/container/index.ts` | M | +2/-0 | 1 | clean | APPLICABLE (add-only, unverified) |
| 48 | `apps/api/src/modules/school/usecases/update-school.usecase.ts` | M | +15/-1 | 1 | clean | APPLICABLE, verify (R-05) |
| 49 | `apps/api/src/routes/index.ts` | M | +2/-0 | 1 | clean | APPLICABLE (add-only, unverified) |

#### F. Middleware, tests, documentation and repo docs (22 files)

| # | File | St | +/- | Commit(s) | Trial merge | Disposition |
|---|---|---|---|---|---|---|
| 50 | `CONTRIBUTING.md` | M | +1/-0 | 1 | auto-merge | SUPERSEDED/DROP (re-check) |
| 51 | `apps/api/src/infrastructure/middleware/rate-limit.middleware.ts` | M | +11/-0 | 3 | auto-merge | ADAPT (envelope code, R-09) |
| 52 | `apps/api/tests/analytics/access.test.ts` | A | +150/-0 | 1,2,3 | add | APPLICABLE (add-only, unverified) |
| 53 | `apps/api/tests/analytics/advanced-analytics.db.test.ts` | A | +358/-0 | 3 | add | APPLICABLE (add-only, unverified) |
| 54 | `apps/api/tests/analytics/advanced.unit.test.ts` | A | +30/-0 | 3 | add | APPLICABLE (add-only, unverified) |
| 55 | `apps/api/tests/analytics/analytics-scope.test.ts` | A | +34/-0 | 1 | add | APPLICABLE (add-only, unverified) |
| 56 | `apps/api/tests/analytics/helpers.ts` | A | +33/-0 | 1 | add | APPLICABLE (add-only, unverified) |
| 57 | `apps/api/tests/analytics/metrics.test.ts` | A | +70/-0 | 2 | add | APPLICABLE (add-only, unverified) |
| 58 | `apps/api/tests/analytics/permissions.test.ts` | A | +62/-0 | 2,3 | add | APPLICABLE (add-only, unverified) |
| 59 | `apps/api/tests/analytics/reporting-period.test.ts` | A | +122/-0 | 1 | add | APPLICABLE (add-only, unverified) |
| 60 | `apps/api/tests/analytics/school-analytics.db.test.ts` | A | +343/-0 | 2 | add | APPLICABLE (add-only, unverified) |
| 61 | `apps/api/tests/analytics/time-zone.test.ts` | A | +74/-0 | 1 | add | APPLICABLE (add-only, unverified) |
| 62 | `apps/api/tests/analytics/timezone-and-defaults.test.ts` | A | +114/-0 | 1 | add | APPLICABLE (add-only, unverified) |
| 63 | `apps/api/tests/analytics/timezone-history.migration.db.test.ts` | A | +105/-0 | 2 | add | APPLICABLE (add-only, unverified) |
| 64 | `apps/api/tests/analytics/wiring.test.ts` | A | +47/-0 | 2,3 | add | APPLICABLE (add-only, unverified) |
| 65 | `apps/api/tests/contracts/parity.test.ts` | M | +8/-0 | 1,3 | clean | APPLICABLE (add-only, unverified) |
| 66 | `apps/api/tests/events/events.test.ts` | M | +1/-1 | 2 | CONFLICT | REDESIGN (conflict; broad exclusion) |
| 67 | `docs/backend/analytics-api-contract.md` | A | +130/-0 | 1,2,3,d | add | APPLICABLE, edit for accuracy |
| 68 | `docs/backend/analytics-architecture-audit.md` | A | +337/-0 | 1,2,3,d | add | APPLICABLE, edit for accuracy |
| 69 | `docs/backend/analytics-entitlements.md` | A | +56/-0 | d | add | APPLICABLE, edit for accuracy |
| 70 | `docs/backend/analytics-metrics.md` | A | +95/-0 | 2,3,d | add | APPLICABLE, edit for accuracy |
| 71 | `docs/backend/analytics-testing.md` | A | +165/-0 | 1,2,3,d | add | APPLICABLE, edit for accuracy |

Totals: A 31, B 8, C 3, D 4, E 3, F 22 = **71 files; none omitted** (`git diff --name-status -M f38f4a7 pr/85 | wc -l` = 71).

## 5. Conflict and coordination matrix (evidence-based)

### 5.1 PR #85 against current `refactor/modules`

| Area / path | Target-side change since merge base | Effect on PR #85 | Verdict |
|---|---|---|---|
| `apps/api/src/generated/public/{edge.js,index.d.ts,index.js,package.json}` | `c49bd12` (2026-11-22) regenerated the public and tenant clients | Trial merge: **conflicts**. `index-browser.js` and `schema.prisma` merged textually but are generated output | REGENERATE after the schema change; never hand-merge. CI step "Committed Prisma clients are up to date" runs `git diff --exit-code -- apps/api/src/generated`, so a stale copy fails CI |
| `apps/api/tests/events/events.test.ts` | `1a08e47`, `7b117ed` rewrote the baseline guard (`ROLE_REVOCATIONS`, `laterAdditions`) | Trial merge: **conflict** on the `added[t.key] = ...` line. PR adds `&& !x.startsWith("analytics.")` | REDESIGN (R-03) |
| `apps/api/src/foundation/role-templates.registry.ts` | `87728a0`, `1a08e47`, `b78e676`, `fb70659`, `9dc7d3a`: principal lost `school.update`, `school_settings.manage`, `message_templates.manage`, `automation.manage`; bursar gained `students.lookup`, `school.dashboard.counts`, lost `students.view`/`enrolment.view` | Text merges cleanly; meaning must be re-reviewed. Static check on target: principal and branch_principal still hold `students.view`, `enrolment.view`, `staff.view`, `attendance.view`, `grades.view` (ALL / BRANCH); bursar holds `fees.reports.view:ALL` | REDESIGN review (R-02) |
| `apps/api/src/infrastructure/middleware/rate-limit.middleware.ts` | `99687ec` added `code: "RATE_LIMITED"` to every limiter message | Merges cleanly; the new `analyticsExportLimiter` message has no `code` | ADAPT (R-09) |
| `packages/contracts/src/index.ts` | `ff41ba2`, `abd173a`, `6417d36` added exports | Appended `export * from "./analytics"` merges cleanly. All 34 exports of `analytics.ts` were checked for name collisions with the other contract files: none | Applicable |
| `CONTRIBUTING.md` | `e81fc22`, `de72be4` reworked branch workflow | Merges cleanly. PR adds one ownership-table row for Analytics (`@younghustler252`) | Re-check wording against the new workflow; otherwise applicable |
| `apps/api/prisma/public.prisma` | none | Adds `SchoolTimezoneHistory` model and the `School.timezoneHistory` relation | Applicable |
| `apps/api/prisma/migrations/` | none after `20261116110000_platform_settings_singleton` | New `20261121100000_school_timezone_history` sorts after the latest target migration, so ordering is fine | Applicable, gated (R-01) |
| `container/index.ts`, `routes/index.ts`, `features/permissions.registry.ts`, `features.registry.ts`, `sync-registries.ts`, `update-school.usecase.ts`, `parity.test.ts`, `contracts/errors.ts` | none | Apply as authored | Applicable (compile not run) |
| Imports used by Analytics (`finance-reports/domain/csv`, `report.types`, `foundation/access.service`, `rbac.middleware` `ensureAccess`/`requireAnyPermission`, rate-limit `storeFor`/`perUserKey`, `tests/helpers/test-database`, `prisma.client` `getTenantClient`) | various | All still exist on target (path and symbol checks). Signatures were not compiled | Verify with `typecheck` |

### 5.2 Coordination with R0.7 (PR #107) and the current lifecycle

PR #107 changes 41 files (`worker.ts`, `infrastructure/jobs/**`, `config/env.ts`, `.env.development.example`, lifecycle tests, `docs/architecture/background-processing.md`). **Common files with PR #85: none.**

| Area | Evidence | Risk | Coordination |
|---|---|---|---|
| Worker lifecycle, queues, start-up/shutdown | PR #85 adds no queue, worker, cron or Redis-job code (grep of the Analytics module returned nothing) | None expected | None. Do not touch `worker.ts` or `infrastructure/jobs/**` |
| DI container | PR #85 adds `registerAnalytics` to the `modules` array in `container/index.ts`; PR #107 does not touch that file | Low: a later textual conflict only if another work package edits the same array | Re-apply, do not resolve blindly |
| Database lifecycle | `8aa9d7e` (#102) replaced `prisma.client.ts` with a managed tenant pool (`pool/*`, `managed-pg-adapter.ts`). Analytics reads use `getTenantClient()`; finance uses `$queryRawUnsafe` on that client; timezone history uses the public `prismaClient` and `$transaction` | Unverified: raw queries and an interactive public `$transaction` under the managed adapter, and connection-budget impact (Analytics adds no new pools) | Run the Analytics DB suites and `check:db-budget` after rebase (gate G3) |
| Redis in rate limiting | `storeFor()` keeps a module-level `shared` ioredis client created lazily; the new limiter reuses it. It is not part of R0.7's resource registry | Unverified: whether R0.7 shutdown should close this client | Raise as a question to the R0.7 owner after #107 merges; Analytics must not edit this |
| Test infrastructure | `tests/helpers/test-database.ts` and `tests/setup/env.ts` exist on target with the names the Analytics DB tests import | Low | Run suites after rebase |

## 6. Applicability summary

- **Still applicable (add-only, no collision):** all 31 module files, 13 test files, 5 docs, contract files, registry wiring, routes/container wiring, schema and migration.
- **Superseded:** the PR's generated client output; the `CONTRIBUTING.md` row needs a wording check against the new workflow.
- **Incompatible as written:** the Events guard-test edit (conflict, and it hides unrelated additions).
- **Requires redesign / re-review:** role-template grants (R-02, R-03); export hardening and rate limiting (R-08, R-09); evidence for production data and performance (R-01, R-12).

## 7. Risk and gap register

Severity: H blocks the rebase or is a safety issue; M must be resolved inside the stated part; L track.

| ID | Sev | Finding (evidence) | Required resolution | Part |
|---|---|---|---|---|
| R-01 | H | **Timezone-history migration and production backfill.** The SQL rebuilds history from `AuditLog` rows where `action='school.updated'` and `newValue->>'timezone'` is set; if the rebuilt latest zone differs from `School.timezone` the whole trail is discarded and one open row from `School.createdAt` is written. Changes made before audit logging cannot be recovered (stated in the SQL header). The migration file was **modified in stage 2** (`fccc7f3`), so its content changed within the PR | Run on a production-shaped copy; record counts of schools by outcome (rebuilt / collapsed / untrusted), compare against audit counts; confirm no environment ever applied the stage-1 version (checksum). Owner sign-off on "old reports for untrusted schools read in the current zone" | 1 |
| R-02 | H | **Role templates versus the "unchanged" claim.** `docs/backend/analytics-api-contract.md:95` says "no role template was changed", and `analytics.permissions.ts` says "Role templates are not changed by this module". The PR in fact adds `analytics.view:ALL` (principal), `analytics.view:BRANCH` (branch_principal) and `analytics.finance.view:ALL` (bursar) in `role-templates.registry.ts`, introduced in stage 2 (`fccc7f3`). Templates are editable; existing schools only receive new keys through `sync:registries` then `sync:school-roles` | Replace the blanket claim with the staged statement in section 8.1 (Part 1 introduces no role-template grants; Parts 2 and 3 introduce only the explicitly approved grants, with exact template/key/scope entries and rollout treatment). The docs must not say "no role template was changed" for the full rollout, and must not be made true only temporarily. Re-decide each grant against the current templates (principal no longer changes school configuration; bursar now uses `students.lookup`) | 1 (wording only), 2 (principal, branch_principal), 3 (bursar) |
| R-03 | H | **Events regression guard.** The PR adds `&& !x.startsWith("analytics.")` so any `analytics.*` addition to any template (including `analytics.export` or `platform.analytics.view`) passes the Events test. `permissions.test.ts` does assert a matrix, but only for analytics keys; the Events guard no longer protects them against accidental grants to other roles | Replace with the target's `laterAdditions` mechanism: list the exact `template:key:scope` additions; keep `permissions.test.ts` exact | 2, 3 |
| R-04 | M | **Registry synchronisation and defaults.** Features/permissions come from registries via `sync:registries`; plan defaults are written by `syncAnalyticsEntitlementDefaults`, additive only, found by `Plan.systemKey` (exists on target), skipped silently when a feature definition is not yet synced (`skippedFeatures`) or a plan is missing (`missingPlans`). `analytics.finance` requires `modules.fees` (exists on target). Order in `sync-registries.ts` places defaults after `syncDefaultPlans` | Test that a fresh DB and a repeat run both converge; assert report output in CI; decide whether a non-empty `skippedFeatures`/`missingPlans` fails the sync | 1 |
| R-05 | M | **School timezone update hook.** `update-school.usecase.ts` records the change after the school is saved, swallows errors (`console.error`), and the record is a separate public-schema transaction, so a failed record leaves history behind `School.timezone`. Reader code compensates by starting the new zone "now" | Accept or tighten (retry/outbox is out of scope here); add a test for the failure path; verify the optional dependency resolves under Awilix PROXY | 1 |
| R-06 | M | **Registry duplication of finance entitlement.** `analytics.finance.view` is granted to the bursar template in stage 2 while finance analytics ships in stage 3 | Move that grant to Part 3 | 3 |
| R-07 | M | **Platform permission registered early.** `platform.analytics.view` is registered with no endpoint (Stage 4 out of scope) | Keep registered only if the owner agrees; otherwise defer to Stage 4 | 1 |
| R-08 | H | **CSV export safety.** Formula defusing relies on the shared writer, which defuses only `text`-typed columns (`=`, `+`, `-`, `@`, tab, CR); `date`/`number` cells are quoted but not defused, and header labels are not defused (labels are static today). Row limit is applied **after** the full report is computed and only when `maxExportRows` is not `null` (null = unlimited). Authorisation order is documented as route guard, then report permission/entitlement, then scope; audit log is written after generation with who/key/filters/period/zone/row count; no stored file | Test hostile values (branch/class/subject names starting `=+-@`); bound the work before generating (cap rows or range before querying); decide a ceiling for null limits; confirm audit failures cannot be skipped silently (`auditService.log` behaviour on target) | 3 |
| R-09 | M | **Rate-limit reconciliation.** `analyticsExportLimiter`: 10/user/min, per-user key, placed before `requireAnalytics("export")`. Its message lacks `code: "RATE_LIMITED"` required by the target's error envelope (`99687ec`). Redis store fails open (`passOnStoreError`) | Add the code; test the response shape; document fail-open behaviour; decide whether to place after the entitlement check | 3 |
| R-10 | M | **Missing HTTP-level verification.** No test boots the app or calls a route; existing tests are unit, wiring and DB-level | Add request-level tests for auth, tenant, permission and entitlement failures, validation errors, headers on CSV, and the 429 envelope | 1 (capabilities), 2, 3 |
| R-11 | L | **Frontend dashboard missing.** PR #85 changes no `apps/web` file; no dashboard exists | Out of scope for R5.1 Parts 1 to 3; track separately | none |
| R-12 | H | **Query bounds, indexes, plan evidence.** Bounds exist in code (`MAX_BUCKETS = 400`, plan lookback and maximum range validated before any query, `take` limits on some reads) but **no `EXPLAIN` evidence exists**. Current tenant indexes on target: `FeeInvoice` (`studentId,status`; `termId,status`; `status,dueDate`; `branchId`) has no index on `issueDate`, which the finance queries filter and group by; `JournalEntry(entryDate)` exists; `Grade` has a unique `(studentId,termId,classSubjectId)` and `sheetId`, but no `termId` index while academics groups by term; `Attendance` has `(classId,date)` and `(termId,date)` but none on `date` alone for school-wide ranges; `Student`/`Staff` lack date indexes for join/exit ranges. PR #85 adds no tenant schema change | Capture `EXPLAIN (ANALYZE, BUFFERS)` on representative volumes for each report; add indexes only if evidence demands, as a separate reviewed tenant migration | 2 (read reports), 3 (finance, academics) |
| R-13 | M | **Raw SQL.** Six `$queryRawUnsafe` calls in the finance repository use positional parameters (`$1::date`, `$2::date`) with no string interpolation of user input | Keep parameterised; add a test that dates are validated before reaching SQL; confirm behaviour under the managed adapter | 3 |
| R-14 | M | **Scope and tenancy.** School id comes from `req.schoolId` only; branch and person from the access object; non-school users must be rejected | Cover with HTTP tests (R-10), including a cross-school attempt | 1 to 3 |
| R-15 | L | **Cross-module coupling.** Export use case imports `finance-reports/domain/csv` and types | Accept as read-only reuse or move the writer to shared code in a separate change | 3 |
| R-16 | L | **Stale docs.** `analytics-architecture-audit.md` was written against `refactor/api` ("58 ahead, 7 behind"; branch/PR target instructions) and is out of date for `refactor/modules` | Update docs per part so they describe the rebased state | 1 to 3 |

## 8. Proposed three-part implementation sequence

**Agreed plan: three separate PRs, each reviewed and merged before the next begins.** Part 2 starts only after Part 1 is reviewed and merged; Part 3 starts only after Part 2 is reviewed and merged. Parts are never combined into one PR, and no part is started early on a stacked branch. All three begin only after gate G1 (section 9). Each part is its own PR against `refactor/modules`, regenerated from PR #85 content (selective reconciliation, no wholesale merge). Branch names suggested: `feat/analytics-r5.1-part1-foundation`, `-part2-school-reports`, `-part3-advanced-exports`.

### 8.1 Role-template documentation contract (applies to every part)

The Analytics docs, the API contract and the permission comments must describe role templates accurately across the **whole** rollout, not only the current stage. In particular, `docs/backend/analytics-api-contract.md:95` ("no role template was changed") and the comment in `analytics.permissions.ts` ("Role templates are not changed by this module") must not survive in that form, and must not be made true only temporarily.

Staged statement to use in the docs:

- **Part 1** introduces no role-template grants and does not modify role templates. The school admin holds the keys through the locked all-access template; other roles receive them through the role editor.
- **Part 2** introduces only these grants, **pending owner approval** and each with a matching exact entry in the Events guard test:

  | Template | Key | Scope |
  |---|---|---|
  | `principal` | `analytics.view` | `ALL` |
  | `branch_principal` | `analytics.view` | `BRANCH` |

- **Part 3** introduces only this grant, **pending owner approval**, with a matching exact Events guard entry:

  | Template | Key | Scope |
  |---|---|---|
  | `bursar` | `analytics.finance.view` | `ALL` |

- No template receives `analytics.export` or `platform.analytics.view` in any part.
- **Rollout treatment** (to be verified, not yet run): role templates are editable, so existing schools do not receive new keys automatically. PR #85's own audit doc states sensitive keys need `sync:registries` then `sync:school-roles`. Each part that adds a grant must document a dry-run (`npm run sync:school-roles:dry-run -w apps/api`) and the decision on whether to apply it to existing schools. The script's behaviour was not re-verified against the current target in this report.

### Part 1: Foundation (PR #85 stage 1: `685db9e`, plus the migration test from `fccc7f3`)

- **Scope (files):** `apps/api/prisma/public.prisma`; migration `20261121100000_school_timezone_history/migration.sql` (final stage-2 content, subject to R-01); regenerated `apps/api/src/generated/public/*` (produced by `npm run prisma:generate`, not copied); `packages/contracts/src/{analytics.ts,errors.ts,index.ts}` limited to what Part 1 uses; foundation registries (`features.registry.ts`, `permissions.registry.ts`, `sync-registries.ts`); module files for features, permissions, entitlement defaults, scope/errors/time-zone/reporting-period domain, timezone repository and service, entitlements and access services, guard, capabilities use case, controller, routes (`/capabilities` only), container; `container/index.ts`, `routes/index.ts`; `update-school.usecase.ts`; tests `access`, `analytics-scope`, `reporting-period`, `time-zone`, `timezone-and-defaults`, `timezone-history.migration.db`, helpers, `parity.test.ts` (Part 1 pairs); docs (contract, entitlements, audit, testing; apply the staged role-template wording from section 8.1 and the R-16 refresh); `CONTRIBUTING.md` row if still wanted.
- **Excluded:** any change to role templates (`role-templates.registry.ts`), the Events test, rate limiter, report repositories/use cases, finance/academics/export code.
- **Dependencies:** Gate G1 (Part 1 prerequisites below).
- **Acceptance criteria:** migration applies on an empty DB and on a production-shaped copy with the R-01 evidence recorded; regenerated client matches `public.prisma` (`git diff --exit-code -- apps/api/src/generated` clean after generation); `sync:registries` converges twice with a recorded report; capabilities route returns the documented shape for a school admin and refuses others; HTTP-level tests added (R-10); Part 1 does not modify role templates; planned Part 2/3 grants remain documented as pending owner approval.
- **Test commands (run from repo root):** `npm ci`; `npm run prisma:generate -w apps/api`; `git diff --exit-code -- apps/api/src/generated`; `npm run prisma:migrate:deploy:public -w apps/api`; `npm run typecheck -w apps/api`; `npm run check:db-budget -w apps/api`; `npm test -w apps/api` (DB suites need `TEST_DATABASE_URL`); `npm run sync:registries -w apps/api` (twice).
- **Handoff:** PR description lists migration evidence counts (R-01), sync reports, open decisions on R-05 and R-07.

### Part 2: Basic school analytics (PR #85 stage 2: `fccc7f3`)

- **Scope:** `analytics-read.repository(.impl).ts`, `analytics-period.service.ts`, `domain/metrics.ts` (stage-2 content), `school-analytics.usecases.ts`, controller/route additions for `/overview`, `/students`, `/enrolments`, `/staff`, `/attendance`; capabilities and access service updates; contracts additions; role grants for **principal and branch_principal only** (`analytics.view`; pending owner approval, see section 8.1), with an Events guard update that names each exact addition instead of a prefix exclusion (R-03); tests `metrics`, `permissions` (restricted to Part 2 roles), `wiring`, `school-analytics.db`, plus HTTP tests; docs.
- **Excluded:** bursar/finance grant, academics, finance, exports, rate limiter.
- **Dependencies:** Part 1 merged; gates G2 (role-template decision) and G3 (DB lifecycle suites green).
- **Acceptance criteria:** each endpoint enforces permission, plan entitlement, scope and range limits before querying; Events guard passes with exact additions only; `EXPLAIN` evidence recorded per report on representative data (R-12); principal and branch_principal behaviour verified over HTTP; an `npm run sync:school-roles:dry-run -w apps/api` run documented for rollout.
- **Test commands:** as Part 1 plus `npm test -w apps/api` focused on `tests/analytics` and `tests/events`; derived targeted form (not run): `cd apps/api && npx tsx --import ./tests/setup/env.ts --test "tests/analytics/*.test.ts" tests/events/events.test.ts`.
- **Handoff:** list of indexes proposed (if any), grants table, dry-run output.

### Part 3: Advanced analytics and exports (PR #85 stage 3: `f6fe16e`)

- **Scope:** academics and finance repositories and use cases, `analytics-helpers.ts`, `analytics-export.usecase.ts`, `/academics`, `/finance`, `/exports/:key` routes and controller; `analyticsExportLimiter` (with `code: "RATE_LIMITED"`); bursar `analytics.finance.view` grant (pending owner approval, see section 8.1) plus matching Events guard entry; contracts and DTO additions; `advanced.unit` and `advanced-analytics.db` tests, HTTP tests; docs.
- **Excluded:** Stage 4 Platform Analytics, frontend.
- **Dependencies:** Part 2 merged; gate G4 (Finance/Report Cards/Authentication roadmap items that change finance or role data are merged, per the issue's sequencing).
- **Acceptance criteria:** CSV tests with hostile values for every text column; row cap enforced before heavy work and a defined ceiling when the plan limit is null (R-08); 429 shape matches the envelope (R-09); audit record verified for every export; finance and academics plans captured (R-12, R-13); permission matrix test updated for the bursar grant.
- **Test commands:** as Part 2.
- **Handoff:** security review notes, performance evidence, open questions for Stage 4.

## 9. Dependency gates and what can run when

| Gate | Condition | Runnable now? |
|---|---|---|
| G0 | This report reviewed | Yes (this PR) |
| G1 | Roadmap sequencing: R0.7 (#107) and R0.6 and the remaining packages (Report Cards, Finance, Authentication) merged before R5.1 begins, per Issue #108. Re-fetch `refactor/modules` and re-run section 10 | **No.** #107 is open; R0.6 has no branch/PR found |
| G2 | Owner decision on role grants (R-02/R-03) against the then-current templates | No (after G1) |
| G3 | PostgreSQL and Redis available (CI service containers or local) | Not in this environment |
| G4 | Prior finance/role work merged, then re-inspect finance tables, `modules.fees`, templates | No |

Can be done now (static, repeatable): SHA capture, file inventory, trial-merge conflict listing, import-path resolution, registry/permission static reads, index review. Must wait: `npm ci`, `typecheck`, `npm test`, migration deploy and backfill verification, `EXPLAIN` plans, `check:db-budget`, `sync:registries`, HTTP tests, anything involving the final shape of `refactor/modules`.

## 10. Reproducible commands and results (run 2026-12-11)

```
git clone https://github.com/younghustler252/multi-school-portal.git repo && cd repo
git fetch origin refactor/modules '+refs/pull/85/head:refs/remotes/pr/85' '+refs/pull/107/head:refs/remotes/pr/107'
git rev-parse origin/refactor/modules pr/85 pr/107
  -> 8aa9d7e5f0c9f9f7fe85ed3bf3f42c88ef83ad9f / f6fe16e5bd865b8b8953d25112c34644ee44effc / d77945ba28e5bd9ed3e9dfedf1363fe2426d72dd
git merge-base origin/refactor/modules pr/85                      -> f38f4a70d079687478a671e4c81697408d3da6ef
git rev-list --count f38f4a7..origin/refactor/modules             -> 174
git rev-list --count f38f4a7..pr/85                               -> 5
git diff --name-status -M f38f4a7 pr/85 | wc -l                   -> 71   (A 51, M 20)
git diff --shortstat f38f4a7 pr/85                                -> 71 files changed, 14954 insertions(+), 6359 deletions(-)
git checkout --detach origin/refactor/modules && git merge --no-commit --no-ff pr/85 ; git diff --name-only --diff-filter=U ; git merge --abort
  -> conflicts: apps/api/src/generated/public/{edge.js,index.d.ts,index.js,package.json}, apps/api/tests/events/events.test.ts
  -> auto-merged (textual only): CONTRIBUTING.md, role-templates.registry.ts, generated/public/{index-browser.js,schema.prisma}, rate-limit.middleware.ts, packages/contracts/src/index.ts
comm -12 <(git diff --name-only $(git merge-base origin/refactor/modules pr/107) pr/107 | sort) <(git diff --name-only f38f4a7 pr/85 | sort)
  -> (empty: no file common to #107 and #85)
```

Path-resolution check (not a compile): a script resolved every relative import in the PR's added `.ts` files against the target tree plus the PR's added files and reported **0 unresolved**. Static reads of target `role-templates.registry.ts`, `rate-limit.middleware.ts`, `csv.ts`, `tenant.prisma` indexes and `package.json` scripts back the statements above. The trial merge was performed in a throw-away clone and aborted; no ref other than this report's branch was created or changed.

## 11. Handoff

- **Completed:** fresh SHAs, 71/71 inventory, trial-merge conflicts, R0.7 overlap analysis, risk register, three-part plan, gates.
- **Unresolved questions:** (1) Is R0.6 tracked anywhere (no branch or PR found)? (2) Should `platform.analytics.view` stay registered before Stage 4 (R-07)? (3) What ceiling applies to exports when the plan limit is null (R-08)? (4) Did any environment apply the stage-1 version of the migration (R-01)? (5) Should the shared Redis rate-limit client join R0.7's resource registry? (5a) Owner approval of the three role grants listed in section 8.1. (6) Is the PR #85 description's "templates unchanged" text the same claim as the docs line (not retrievable from the PR page)?
- **Exact next step:** after this report is reviewed and the roadmap prerequisites (gate G1) are merged, re-fetch `refactor/modules`, re-run section 10 to confirm nothing moved, then start **Part 1** only.
- **Blockers:** gate G1 (R0.7 #107 open; R0.6, Report Cards, Finance and Authentication not yet complete); no implementation or rebase has been done; no database or Redis in the preparation environment, so no test or migration result is claimed here.
