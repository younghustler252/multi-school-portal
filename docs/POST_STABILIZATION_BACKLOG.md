# Post-Stabilization Backlog

Updated: 2026-12-06

This document records work intentionally deferred while `refactor/api`, `refactor/web`, and `refactor/modules` are stabilized and reconciled. Closing a PR below does **not** mean its changes are integrated or shipped.

## 1. Deferred dependency upgrades

The following PRs were closed during repository consolidation:

| PR | Upgrade | Post-stabilization action |
| --- | --- | --- |
| #93 | 30 minor/patch dependency updates | Re-evaluate the complete package/lockfile diff against the consolidated baseline. The current API and WEB manifests still show older versions for several packages; do not assume these updates are already integrated. Review Prisma 7.8 -> 7.10.1, React/React DOM, Next, Supabase, Axios, Brevo, and all transitive lockfile changes. |
| #43 | TanStack React Table 8 -> 9 | Major-version compatibility review; migrate only with focused tests. |
| #42 | BullMQ 5 -> 6 | Major-version compatibility review for queues, workers, schedulers, and retry semantics. |
| #41 | Brevo SDK 5 -> 6 | Review API changes and email delivery integration. |
| #40 | @types/node 20 -> 26 | Align types with the supported Node runtime and toolchain before upgrading. |
| #38 | actions/setup-node 4 -> 7 | Review runner/runtime compatibility and workflow behavior. |
| #37 | actions/checkout 4 -> 7 | Review workflow compatibility and permissions/security behavior. |

The PRs were closed as deferred maintenance, not merged. Their source branches should be retained until the branch cleanup is performed with a branch-deletion-capable workflow; do not treat closing a PR as deleting its branch.

## 2. Dependency and CI findings to revisit

- PR #93 had reported failures in audit, Prisma client check, and web typecheck. Re-run these against the consolidated branch and distinguish pre-existing baseline failures from regressions.
- PR #40, #38, and #37 had failed CI across all three jobs in the earlier review. Reassess after the baseline workflows are stable.
- PR #43, #42, and #41 had no CI run recorded in the earlier review. They remain unvalidated.
- Preserve the existing known audit advisories and frontend lint/typecheck baseline separately; do not silently classify them as caused by these dependency PRs.

## 3. API test-suite branch inventory

Comparison against `refactor/modules` on 2026-12-06:

| Branch | Commits ahead of modules | Commits behind modules | Changed files in comparison | Decision |
| --- | ---: | ---: | ---: | --- |
| `api-test-suite` | 25 | 240 | 5 | Retire after confirming any unique useful tests are preserved. |
| `api-test-suite-refresh` | 15 | 40 | 14 | Keep as the single reference branch for now; audit and selectively preserve useful assets. |
| `chore/api-postman-suite` | 26 | 241 | 45 | Retire after checking its unique Postman assets against the retained refresh branch. |

These branches are divergent, not cleanly contained in `refactor/modules`. The refresh branch is the closest of the three to the current integration branch, but this comparison alone does not prove that every test or collection is preserved. Do not delete any of these refs until the unique-file/content audit is complete.

## 4. Other divergent legacy branches

The following branches have substantial unique history relative to `refactor/modules` and must not be bulk-deleted:

- `phase2/audit-answers`
- `phase2/online-payment`
- `phase2/review-fees-payments`
- `phase2/review-grades`

The 2026-12-06 comparisons reported approximately 100+ commits ahead and 29 behind for each, with the API returning a capped 300-file comparison. These require individual ancestry, PR, and unique-work review after stabilization. They are not part of the agreed three-branch active development model unless explicitly reactivated.

Also present: `archive/main-before-refactor-modules-2026-11-20`, `docs/branch-inventory`, and `phase2/audit-answers` etc. Keep archive/reference branches until their purpose and recoverability are confirmed.

## 5. Active work intentionally retained

- Core: `main`, `refactor/modules`, `refactor/api`, `refactor/web`
- Feature work: Analytics PR #85, UI/UX PR #63, Teacher handover PR #33

These remain open/retained and should continue through the existing review and merge discipline.

## 6. Exit criteria for final cleanup

1. Complete API and WEB stabilization and merge the agreed work into `refactor/modules`.
2. Reconcile API/WEB contracts, Prisma generated clients, migrations, typechecks, tests, and dependency manifests.
3. Audit each deferred dependency PR against the consolidated baseline and create focused replacement work only where justified.
4. Compare the three API testing branches by actual file content; preserve the best reference assets before retiring the other two.
5. Review each legacy `phase2/*` branch for unique commits and recoverable work before deletion.
6. Delete only branches confirmed obsolete, preserving the agreed core and active feature branches.

## 7. Findings recorded during the API/WEB reconciliation (PR #94)

Recorded, not fixed: PR #94 is limited to integration conflicts and regressions. Nothing below was found to stop the integrated branches working together, and each item behaves the same on the unmodified source branches unless noted.

### 7.1 Web calls with no matching backend route (39 calls)
Found with `tools/audit-web-endpoints.py` on the integrated tree (209 web calls, 469 backend routes); the unmodified `refactor/modules` baseline had 85. These are the old-model screens that the contract reviews (`docs/frontend/*_CONTRACT_REVIEW.md`, `CONTRACT_AUDIT.md`) already plan to move. The script also lists `POST /grades/sheets/{}/{}`; that is a false positive (the web builds the path from the action name, and submit, approve, publish and lock all exist).
- `fees/services/fee.api.ts`: `DELETE /fees/invoice-items/{}`, `GET /fees/defaulters`, `PATCH /fees/invoices/{}/waive`, `POST /fees/defaulters/ping`, `POST /fees/invoices/bulk`, `POST /fees/invoices/class`, `POST /fees/invoices/copy-from-class`, `POST /fees/invoices/{}/record-payment`, `PUT /fees/invoice-items/{}`
- `grades/services/grade.api.ts`: `GET /grades/config`, `GET /grades/me`, `POST /grades`, `POST /grades/bulk`, `POST /grades/publish`, `PUT /grades/config`, `PUT /grades/{}`
- `guardians/services/guardian-portal.api.ts`: `GET /grades/my-children`
- `notifications/services/notification.api.ts`: `PATCH /notifications/{}/read`
- `report-cards/services/report-card.api.ts`: `GET /report-cards/bulk-status/{}`, `GET /report-cards/me`, `GET /report-cards/my-children`, `POST /report-cards`, `POST /report-cards/bulk`, `POST /report-cards/{}/send`, `PUT /report-cards/{}`
- `school/services/school-settings.api.ts`: `POST /school/settings/letterhead`
- `students/services/student.api.ts`: `DELETE /students/{}`, `POST /students/batch`, `POST /students/bulk-create`
- `super-admin/services/feedback-management.api.ts`: `GET feedback`, `PUT /feedback/{}`
- `super-admin/services/school-management.api.ts`: `GET /super-admin/schools/{}/activity`, `POST /super-admin/schools/{}/impersonate`, `POST /super-admin/schools/{}/reset-admin-password`
- `super-admin/services/super-admin.api.ts`: `DELETE /super-admin/users/{}`, `GET /super-admin/stats`, `GET /super-admin/stats/mrr-trend`, `GET /super-admin/users`, `POST /super-admin/schools/{}/impersonate`

### 7.2 Database-backed API tests that failed on the source branches — RESOLVED on `dev/young-tech-01/postgres-ci-remediation` (PR #101)
These were diagnosed and fixed; see the completion report in `docs/tasks/young-tech-01-postgres-ci-remediation.md`. In short: Events (`pg_advisory_xact_lock` called through `$queryRaw`), Staff Branches (`listActiveBranches` threw instead of rejecting), Graduation/Student Import/Finance (fixtures that broke required `branchId` and invoice check constraints), and a real defect in the student import (students were created without a branch). `tests/subscriptions/school-invoice-history.db.test.ts` and `tests/user/list-platform-users.db.test.ts` also passed in the full runs on this branch with 0 cancelled, so they needed no change here.

### 7.3 Test-infrastructure and tooling notes
- **Fixed in PR #101:** `npm test -w apps/api` used `--test-force-exit`, which made the runner exit while a test file still had unreported groups. The file was shown as passed with 0 failed and 0 cancelled, so reported totals varied from run to run (observed here: 2,104 and 2,122 on the same code; CI run #450 lost 26 payroll tests). The flag is removed. The only file that needed it to end (`graduation.db.test.ts`, which left the shared Redis connection open) now closes it. Every test file was checked to exit on its own.
- Open risk: any new test that leaves a connection or timer open now hangs the job instead of being cut off. Consider a job-level `timeout-minutes` in CI and, as a guard against silent loss, a check that the reported test count does not drop unexpectedly.
- CI now runs the database-backed tests against a PostgreSQL service (the earlier note that it did not is out of date).
- Two tenant migration pairs share a timestamp (`20261027090000_*`, `20261031090000_*`); they predate the reconciliation and apply in name order.
- CI warns that Node.js 20 actions are deprecated (`actions/checkout@v4`, `actions/setup-node@v4`).
- `apps/web` lint reports 62 warnings and 0 errors.

### 7.4 Checks that could not run in the reconciliation environment
- `prisma generate`, `prisma validate` and `prisma migrate diff` (the Prisma engine download is blocked there). Still to run in CI or locally: regenerate both clients and diff them against the committed `apps/api/src/generated`, and compare the schema with the migrations. Done instead: all 26 public and 47 tenant migrations applied in order to fresh PostgreSQL 16 databases, and the committed generated client was compared with `refactor/api` (byte-identical).
- The exact CI web build (`next build` needs Google Fonts). A webpack build with a mocked font response compiled and generated 69 of 69 pages.

### 7.5 Re-check requested by section 2
Against the integrated tree: `npm audit --omit=dev --audit-level=high` exits 0 (1 low advisory) and the web typecheck passes. The unmodified `refactor/modules` baseline fails both (audit finds high and critical advisories; web typecheck fails). The Prisma client check in section 2 was not run (see 7.4).
