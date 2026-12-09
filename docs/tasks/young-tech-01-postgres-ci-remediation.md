# Developer Assignment — PostgreSQL CI Failure Remediation

**Developer ID:** `young-tech-01`  
**Task:** Remediate the failures exposed by the PostgreSQL-backed API CI run.  
**Working branch:** `dev/young-tech-01/postgres-ci-remediation`  
**Base branch:** `infra/postgres-ci-merge-gates`  
**Related PR:** https://github.com/younghustler252/multi-school-portal/pull/100

## Context

The PostgreSQL-backed CI infrastructure is working: PostgreSQL 16 and Redis 7 start successfully, the disposable `schoolos_test` database is verified, Prisma clients generate, generated-client drift check passes, public migrations apply, and API typecheck passes.

The API test run currently reports:

- 2,058 passed
- 5 failed
- 30 cancelled
- 0 skipped

Observed failure groups:

1. **Events — 4 failed:** PostgreSQL adapter cannot deserialize the PostgreSQL `void` result returned by `pg_advisory_xact_lock`, called through Prisma `$queryRaw`.
2. **Staff Branches — 1 failed:** test reports `No tenant context found`. Determine whether the test setup is invalid or application behavior is incorrect before changing anything.
3. **Graduation — 18 cancelled:** suite setup fails because a fixture creates a student without the required branch relation / `branchId`.
4. **Student Import — 7 cancelled:** suite setup has the same missing required branch relation / `branchId` issue.
5. **Finance Invoice Payments — 5 cancelled:** suite setup fails because the fixture violates the `FeeInvoice_total_adds_up` database constraint.

Treat these as observed CI symptoms, not permission to assume every proposed root cause is correct. Reproduce and inspect the exact tests and implementation before editing.

## Scope and required work

### 1. Events advisory-lock compatibility
- Inspect the Events repository implementation and the Prisma PostgreSQL adapter version/configuration.
- Reproduce the failing lock call against the PostgreSQL service used by CI.
- Implement a safe adapter-compatible approach that preserves transaction-scoped locking semantics.
- Do not remove advisory locking, replace it with an in-process mutex, or silently swallow lock errors.
- Add/adjust a focused regression test proving the lock path works with the actual configured adapter and PostgreSQL.

### 2. Staff Branches tenant-context failure
- Identify the exact failing test, setup path, and tenant-context requirement.
- Trace how the test establishes tenant context and how the repository/service obtains it.
- Decide based on evidence whether the test fixture is wrong or the application has a real tenant-context defect.
- Fix the underlying issue and retain assertions for tenant isolation.

### 3. Graduation and Student Import fixtures
- Inspect the failing suite setup and the current Prisma schema constraints.
- Update test factories/fixtures to create valid branch-linked students and any required related records.
- Prefer shared factory fixes where appropriate; avoid duplicating brittle fixture construction.
- Do not weaken schema constraints or make `branchId` optional merely to make tests pass.

### 4. Finance Invoice Payments fixture
- Inspect the failing invoice fixture and the `FeeInvoice_total_adds_up` constraint definition.
- Correct the fixture so subtotal, discounts, fees/tax, and total reconcile according to the actual schema/business rules.
- Do not remove or bypass the database constraint.

### 5. Full verification
- Run the affected DB-backed suites individually against PostgreSQL.
- Run the full API test suite with the database configured.
- Run API typecheck and any relevant lint/build checks.
- Report exact commands and results. If a suite cannot be run locally, state why; do not report it as passing.

## Non-negotiable constraints

- Do **not** disable, skip, quarantine, or mark failing tests as advisory.
- Do **not** change CI to `continue-on-error` for the API test job.
- Do **not** reduce assertions, remove tenant checks, weaken authorization, loosen database constraints, or replace real PostgreSQL tests with mocks.
- Do **not** change unrelated application behavior or expand scope into general refactoring.
- Preserve transaction boundaries, tenant isolation, and financial invariants.
- Keep changes focused and explain any production-code change with the failure evidence it addresses.
- Do not merge PR #100 or modify `refactor/modules` or `main` directly.

## Deliverables

1. Commit all fixes and regression tests to this assigned branch.
2. Open a pull request **targeting `infra/postgres-ci-merge-gates`**, not `refactor/modules` or `main`.
3. PR description must include:
   - Each failure investigated.
   - Confirmed root cause (or explicitly unresolved cause).
   - Files changed and why.
   - Exact test commands and results.
   - Any remaining limitations.
4. Update this task document with a concise completion report before requesting review.

## Completion criteria

This task is complete only when the five counted failures are resolved for valid reasons, the 30 cancelled tests execute rather than being cancelled by broken suite setup, and the full PostgreSQL-backed API CI job passes without weakening the gate.

## Completion report (young-tech-01)

Verification is by GitHub Actions on PR #101 (no local PostgreSQL was available). Details and evidence are in the PR description.

| Failure | Confirmed cause | Fix |
|---|---|---|
| Events (4 failed) | `pg_advisory_xact_lock` (returns `void`) called through `$queryRaw`; adapter cannot deserialize it | `$executeRaw`, same lock and key; new `tests/events/event-types.lock.db.test.ts` |
| Staff Branches (1 failed) | `listActiveBranches` threw synchronously (not `async`), so `assert.rejects` could not match; tenant guard itself was correct | method made `async`; test and isolation assertions unchanged |
| Graduation (18) / Student Import (7) cancelled | fixtures created students without required `branchId` | shared fixture and inline creates now set it; schema unchanged |
| Student Import (5 failed after fixtures) | **application defect**: `ImportStudentsUseCase` created students with no branch | import resolves the branch like single-student create, saves `branchId`, and refuses classes of another branch; policy + DB regression tests |
| Finance Invoice Payments (5 cancelled) | fixture broke `FeeInvoice_total_adds_up` (subtotal 0) and `FeeInvoice_number_when_issued` (draft had a number) | fixture corrected; constraints untouched |

Unresolved / follow-up: `payroll.repositories.impl.ts` (`lockStaff`, `lockLiability`) uses `$queryRawUnsafe` for the same `void` function and may have the Events defect; its tests run in memory, so CI does not exercise it. Not changed (out of scope).
