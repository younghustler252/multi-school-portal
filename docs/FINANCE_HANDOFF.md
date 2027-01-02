# CORE Finance Module — Current Handoff

> **Repository:** `younghustler252/multi-school-portal`  
> **Branch:** `refactor/modules`  
> **Source snapshot:** `0afa40034fd45a8e834f57f81b8074d23b5b2b29` (2027-01-02)  
> **Important:** Finance Stage 4 implementation acceptance is recorded below with merged PR and CI evidence. This does not claim production deployment, live provider operation, or live accountant plan grants; verify those operational items before enabling finance in a deployed environment.

## 1. Core accounting decisions

- Double-entry accounting is the foundation.
- Monetary amounts are persisted as integer kobo (`BigInt`).
- Financial events must post through the shared posting service and preserve idempotency and reversal behavior.
- Approval-sensitive actions must preserve separation of duties and audit history.
- Tenant-owned finance records live in the school's tenant schema.
- Dates and finance reporting must follow the agreed Africa/Lagos business timezone conventions.
- Finance modules may read data owned by other modules, but should not silently take ownership of their write workflows.

## 2. Current implementation map

The following finance-related containers are registered in `apps/api/src/container/index.ts`, and their routers are mounted in `apps/api/src/routes/index.ts`:

| Area | API mount | Current responsibility |
|---|---|---|
| Ledger | `/finance` | Accounts, journals, opening balances, transfers, periods and close/reopen |
| Finance reports | `/finance` | Report catalogue, report execution/export and dashboard |
| Finance settings | `/finance/settings` | School-level finance configuration |
| Bank reconciliation | `/finance/reconciliation` | Statement import, bank/book line matching, adjustments, reconciliation sign-off/reopen |
| Gateway settlements | `/finance/settlements` | Paystack settlement report preview/recording, manual settlement, reversal |
| Fees and invoices | `/fees`, `/fees/invoices`, `/fees/adjustments` | Fee structures, invoice lifecycle, adjustments and fee reports |
| Payments | `/payments` | Payment recording/confirmation, online payment, allocation, credit, refunds and reversal |
| Expenses | `/expenses` | Expense lifecycle, approval, payment, reversal, reports and petty cash |
| Vendors | `/vendors` | Vendor records |
| Budgets | `/budgets` | Budget management |
| Recurring expenses | `/recurring-expenses` | Recurring expense rules |
| Payroll | `/payroll` | Components, staff pay profiles, runs, payslips, loans and remittances |
| Salary transfers | `/payroll/transfers` | Start/send/reconcile/retry/cancel bank-transfer attempts |
| Personal payslips | `/my/payslips` | Signed-in user's payslips |

The API prefixes are mounted under `/api/v1`.

## 3. Phase status

The older phase table in the previous handoff stopped at Payroll Phase 5 and described Phase 6 as not started. That status is obsolete.

The current source contains and wires the Phase 6 workstreams:

- **Finance settings:** registered and mounted at `/api/v1/finance/settings`.
- **Bank reconciliation:** registered and mounted at `/api/v1/finance/reconciliation`; the routes enforce the `finance.bank_reconciliation` plan feature and granular `finance.bank_reconciliation.*` permissions.
- **Gateway settlements:** registered and mounted at `/api/v1/finance/settlements`; the routes use payment permissions and the `modules.fees` feature.
- **Payroll bank transfers:** registered and mounted at `/api/v1/payroll/transfers`; the routes use payroll permissions and `modules.payroll`. The route documentation states that sending is off until both platform and school finance settings allow it.

These statements confirm source wiring, not deployment readiness. Verify public/tenant migrations, generated Prisma clients, provider credentials, worker behavior, settings values, and tests in the target environment before enabling financial operations.

## 4. Important route-level controls

- Ledger routes use finance permissions and the `modules.fees` feature gate.
- Bank reconciliation routes use `finance.bank_reconciliation` plus separate view/import/match/post/complete permissions.
- Gateway settlement routes use payment permissions and `modules.fees`.
- Payroll routes use payroll permissions and `modules.payroll`.
- Salary transfer routes use `payroll.transfers.send` / `payroll.transfers.reconcile`, plus `modules.payroll`; sending has an additional settings gate.
- Every tenant finance route must retain authentication, tenant resolution, permission checks, feature checks where defined, and strict DTO validation.

Inspect the actual route and use-case code before changing permission names, entitlement keys, or state transitions.

## 5. Background processing and provider boundaries

The API and worker are separate processes. The worker entry is `apps/api/src/worker.ts`; worker registrations are in `apps/api/src/infrastructure/jobs/index.ts`. The current worker set includes payment reconciliation, ledger integrity, recurring expenses, and other platform/school lifecycle workers.

Paystack settlement matching and salary transfers are distinct from the incoming webhook front door. Confirm the current provider callbacks, reconciliation behavior, idempotency keys, and unknown-outcome handling before modifying transfer behavior.

## 6. Database and deployment checklist

Before deploying finance changes:

1. Identify whether the change affects the public schema, tenant schema, or both.
2. Add/review the correct migration under `apps/api/prisma/migrations/` or `apps/api/prisma/tenant-migrations/`.
3. Generate Prisma clients with `npm run prisma:generate -w apps/api`.
4. Apply public migrations and tenant migrations using the documented API workspace scripts and the correct environment.
5. Apply tenant migrations to existing schools where required; new-school provisioning alone is not sufficient.
6. Run `npm test` with a dedicated test database configured if the changed tests need database access.
7. Verify registry/role sync when permission or entitlement definitions change.
8. Keep salary transfers disabled until provider configuration, school/platform settings, permissions, and operational reconciliation have been checked.

## 7. Verification status and remaining work

This handoff was reconciled against the merged Finance Stage 4 implementation and the corresponding PR evidence on 2027-01-02. It is a summary of accepted implementation verification, not a deployment certification.

## 8. Finance Stage 4 acceptance status

| Work package | Accepted implementation evidence | Remaining operational boundary |
|---|---|---|
| R3.1 Payroll advisory-lock proof | PR #119 merged (`6a315106f4167c5caebb10f649b4530789cd9805`); 19/19 PostgreSQL-backed tests passed with the real Prisma adapter; post-merge CI #500 passed API/Web/Audit. Issue #118 closed. | Advisory-lock keys remain unqualified by schema; no production deployment/runtime validation is claimed. |
| R3.2 Part 1 — Payroll and Salary Transfers | PR #124 merged (`23dd76c741f8146cdd5eeecba12ceaa5e0bb7301`); PostgreSQL + Express evidence documented in `docs/backend/R3_2_PART1_PAYROLL_SALARY_TRANSFERS.md`; post-merge CI #563 passed. | Live bank/provider integration is not claimed. |
| R3.2 Part 2 — Bank Reconciliation | PR #162 merged (`de5fe8a1ecbc36df63214546699e724c5e6f1802`); PostgreSQL concurrency, migration and Express route evidence recorded; post-merge CI #633 passed. | Production runtime/deployment is not claimed. |
| R3.3 — Finance Reports | PR #224 merged (`f3240515e5a5ec8d8176418ce084a9b02c7945a9`); independent review found no remaining R3.3 code blocker; exact-head CI #740 passed. | Live `finance.reports.accountant` plan grants were not read. Run the read-only query in `modules/finance-reports.md` before enabling in a deployed environment. |
| R3.3 Ledger row-policy follow-up | PR #228 merged (`b49d80e10225c5ff6ba43c0df81c478c6d5ee21c`); integrated CI #746 passed API/Web/Audit. | Existing report limits and ageing runtime boundaries remain as documented in `modules/finance-reports.md`. |

Finance Stage 4 implementation acceptance is complete for the above scope. CI #741's merge-push API worker-test failure was superseded by integrated CI #746 passing on the PR #228 integration commit; do not treat the earlier failure as the final integrated result. No production/staging deployment, live plan-grant query, or live provider transaction is claimed.

The next Finance work should be driven by a concrete roadmap item or operational requirement. Do not reopen these merged work packages solely because older documentation used stale “verification outstanding” wording.