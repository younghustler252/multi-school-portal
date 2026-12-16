# R3.2 Part 1 — Payroll and Salary Transfers: baseline audit, PostgreSQL + Express evidence, fixes and decisions

Issue #120 · Master Roadmap Stage 4 · Scope: Payroll (REM-037 to REM-043) and Salary Transfers (REM-044 to REM-050) only.
Base: `refactor/modules` @ `6a315106` (PR #119 / R3.1 merged). Nothing from R3.1 is repeated or weakened: the adapter-level advisory-lock proof in `payroll-advisory-locks.db.test.ts` is untouched; this PR checks the same invariants one level up, through HTTP.

## 1. How this was done

1. **Baseline audit first.** Each REM entry was compared with the *current* source and migrations, not with the register's "Resolution" text (which refers to older branches). Anything already fixed was only **verified**, never re-implemented.
2. **Real evidence.** New tests run against a real PostgreSQL tenant schema (every tenant migration applied) *and* the real Express app (`src/app.ts`, exactly what the server runs) over a real socket: real request context, `authenticate`, tenant resolution by `Host`, validation, RBAC (`SchoolRole` / `SchoolRolePermission` rows), the plan feature gate (`Subscription` / `PlanEntitlement` rows), controllers and the error handler. Shared setup: `tests/helpers/finance-http-world.ts`.
3. **Reproduce, then fix.** A fix was written only where a test failed on the unchanged baseline. Every fix below has a "before" failure and an "after" pass.
4. **Review pass.** While building the HTTP matrix, anything that looked inappropriate (wrong status, wrong message, misleading list, unsafe default) was checked the same way. Findings are in section 5.

## 2. Baseline audit: REM-037 to REM-050

Legend: **Verified** = already correct on the baseline, now proven on PostgreSQL + HTTP. **Fixed** = defect reproduced on the baseline, then fixed. **Raised** = real gap, product rule not established, behaviour pinned by a test and a decision requested (nothing invented).

| REM | Register claim | Baseline finding | Disposition | Evidence (in `payroll-r32` / `salary-transfers-r32` `.db.test.ts`) |
|---|---|---|---|---|
| 037 One live run per month | partial unique index | Present (migration `20261115090000`), `CreateRun` maps `P2002` | **Verified** | index definition read from `pg_indexes`; 6 concurrent `POST /payroll/runs`: one `201`, five `409 PAYROLL_RUN_EXISTS`; cancel then replace, history kept; **migration safety**: with the index dropped and two live runs for one month the migration raises *"duplicates exist for 2001-03 (2 runs)"*, creates no index and changes no data, and succeeds once a person cancels one |
| 038 Approval threshold | used gross + employer cost | Fixed already (`run.employerCostKobo`) | **Verified** | cost exactly at threshold → two different approvers; threshold − 1 → one; a threshold between the run's cost (260000) and the old double-counted figure (510000) needs only one; maker-checker `403 SELF_APPROVAL_NOT_ALLOWED` and the school switch |
| 039 Profile replacement | transaction + lock | Present (R3.1 proved the lock) | **Verified** | a change that fails *part-way* (duplicate component) leaves the old profile open and creates nothing; 5 simultaneous changes with different dates leave exactly one open profile and no overlap, losers refused by the date rule |
| 040 Stale calculation inputs | approval reads current profile | **Not implemented** | **Raised** (section 6, D1) | profile changed between calculate and approve: approval succeeds, amounts stay as calculated, **bank details come from the new profile** |
| 041 Remittance balance read under lock | lock before balance read | Present (R3.1) | **Verified** | two simultaneous `POST /payroll/remittances` for the whole liability: `201` + `400 REMITTANCE_ACCOUNT_INVALID`, owed ends exactly 0 |
| 042 Due list vs component setup | mismatch | **Real, and worse than the register says** (below) | **Fixed** | tax payable and a general liability missing from due; salaries payable listed |
| 043 HTTP + Postgres tests | missing | Missing | **Done** + defects found (section 5) | 25 Payroll tests: 401, 403 with the permission named, per-action permission matrix, tenant mismatch, feature switch, validation, money contract, OWN/ALL payslip scope |
| 044 Run reversal/pay vs transfers | guard + lock | Present | **Verified** | reversal refused (`409 RUN_HAS_TRANSFERS`, nothing voided) in PENDING, SENDING, PROCESSING, UNKNOWN and SUCCESS; manual pay refused; **race windows**: reverse vs start (3 rounds) and manual pay vs start (2 rounds) never both win and always end consistent; all-cancelled runs can be reversed |
| 045 Reconcile with sending off | reconcile not gated | Present | **Verified** | platform switch off + school switch off: start/send/retry `409 TRANSFERS_DISABLED` (message says which switch); reconciling the UNKNOWN transfer still works and settles it |
| 046 Attribution | initiator recorded as payer | **Real** | **Fixed** | run `paidById` equalled the person who started the transfers although the provider/reconcile confirmed it |
| 047 BigInt → Number total | `Number(total)` | **Real** | **Fixed** | returned `10000000000250000` for an exact `10000000000250001` |
| 048 Preflight | checked only in send | **Real** | **Fixed** | an amount above `MAX_SAFE_INTEGER` was accepted (`201`, PENDING rows created) |
| 049 Reversed transfer reopens run | missing | Present (`reopenAfterReturn`) | **Verified** | webhook `transfer.reversed`: journal reversed, run PAID → APPROVED with `paidById` null, only that payslip back to FINAL, retry creates attempt 2, success pays the run again |
| 050 One live transfer per payslip | constraint | Constraint present; **concurrent start/retry returned 500** | **Fixed** | partial unique index read from `pg_indexes`; the database refuses a second live row and allows a new attempt after FAILED; 3 simultaneous retries → one `201`, two clean `409`; 4 simultaneous starts → one `201`, rest clean `409` |

### REM-042 in detail
Component setup accepts **any** active `LIABILITY` account. The due list showed only subtype `PAYROLL_LIABILITY`. In the **default chart of accounts** that is wrong in both directions:
* `2110 Staff tax payable` has subtype `TAX_LIABILITY` → **withheld PAYE never appeared** (the register's own example, "Tax payable").
* `2100 Salaries payable` has subtype `PAYROLL_LIABILITY` → **unpaid net pay was listed as a remittance**, which `CreateRemittance` refuses ("paid through a payroll run").

Fix (register option B, because restricting component setup could break existing configuration): the due list is now every liability account payroll accrues to (a component's, or one a payslip line was booked to) **plus** every `PAYROLL_LIABILITY` account, excluding Salaries payable and money accounts. New repository method `liabilityAccountIdsInUse()`.

## 3. Fixes (all reproduced first)

| # | Change | Files |
|---|---|---|
| F1 REM-042 | due list derived from what payroll accrues to; Salaries payable excluded | `remittance.usecases.ts`, `payroll.repositories(.impl).ts` |
| F2 REM-046 | run `paidById` and the payment journal's actor are whoever **triggered the confirmation** (sender on a synchronous answer, the person who ran reconcile, or none for a provider webhook). The person who started the transfers stays on each transfer as `initiatedById`. No fallback to the initiator | `transfer-outcome.service.ts` |
| F3 REM-047 | `totalKobo: koboOut(total)` (number while safe, exact digit string above `MAX_SAFE_INTEGER`, as every other money field) | `transfer.usecases.ts` |
| F4 REM-048 | refuse an amount above `MAX_SAFE_INTEGER` in `start`, **before** any row or provider recipient exists: `409 TRANSFER_AMOUNT_UNSUPPORTED` naming the staff member. The check in `send` stays as defence in depth | `transfer.policy.ts`, `transfer.errors.ts`, `transfer.usecases.ts` |
| F5 REM-050 | `start` and `retry` re-check live transfers **after** acquiring the run lock (they used a read taken before the wait), and a violation of the one-live-transfer index (raw SQL reports it as `P2010`/`23505`, not `P2002`) becomes `409 TRANSFER_ALREADY_LIVE` instead of `500` | `transfer.usecases.ts`, `salary-transfer.repository.impl.ts` |
| F6 race losers | a unique-key violation or `DUPLICATE_POSTING` inside approve / reverse / pay, **when the run changed underneath**, is answered `409 STALE_VERSION` ("reload and try again"). If the run did not change it is rethrown untouched (no masking) | `run.usecases.ts` |
| F7 cross-cutting | a request body that is not valid JSON was a **500** (and went to Sentry); now `400 INVALID_JSON` (and `413 PAYLOAD_TOO_LARGE`) | `error-handler.middleware.ts` |
| F8 message | a missing payroll run in transfers said "Salary transfer not found"; now "Payroll run not found" | `transfer.usecases.ts` |

**No schema or migration changes.** `tests/finance/support/payroll-world.ts` (in-memory world) gained the one new repository method.

## 4. Evidence

**Before** (new files on the *unchanged* `src/`): Payroll 20 pass / **5 fail**; Transfers 23 pass / **5 fail** (28 tests then). The failures are the defects above: REM-042 ×2, approval race, payment race, malformed JSON (Payroll); REM-046, retry race, REM-047, REM-048, malformed-JSON-shaped validation (Transfers).
Honest note: the 4-way concurrent **start** failed with `500` in my first baseline run but passed in the clean "before" run: before the fix it is timing-dependent. The retry race fails consistently. After the fix both are deterministic.

**After:** Payroll **25/25**, Transfers **29/29** (the 29th pins the unchanged no-bank-details behaviour, section 6 D2). Six consecutive runs of each file (28 tests at that time): 12/12 green. Full API suite at the time of the run: **2443/2443**, 0 failed, 0 skipped (previous baseline 2390 + 53 new). Existing in-memory finance suites (1148 tests across finance, staff and events) pass unchanged.

Commands (from `apps/api`; PostgreSQL 16.16, Redis 7.0.15, Node 22.23.5, `@prisma/client` and `@prisma/adapter-pg` 7.8.0, `pg` 8.22.0):
```
export NODE_ENV=test TEST_DATABASE_URL=postgresql://schoolos_ci:schoolos_ci@localhost:5432/schoolos_test   # + DATABASE_URL, PUBLIC_/TENANT_DATABASE_URL the same, REDIS_HOST=localhost REDIS_PORT=6379
npx tsx --import ./tests/setup/env.ts --test --test-timeout=120000 --test-reporter=spec tests/finance/payroll-r32.db.test.ts tests/finance/salary-transfers-r32.db.test.ts
npm test
```
In CI a missing `TEST_DATABASE_URL` makes both files **fail**, not skip.

### What is real and what is not
| Real | Substituted / limited |
|---|---|
| PostgreSQL tenant schema, all tenant migrations, adapter-pg pools | **The salary-transfer provider** is a deterministic `FakeTransferProvider` (`tests/helpers/finance-http-world.ts`). Timeouts, duplicate references, refusals and reversals are **contract fixtures** of the documented semantics our code is written for. **No live Paystack/bank was called, no credentials used, and nothing here proves real provider behaviour.** |
| The Express app, middleware, RBAC, plan feature gate, tenant resolution | The app has a real per-IP global rate limit (100 requests / 15 min). Production code is untouched: the test client rotates its **loopback source address** (127.0.0.x) every ~80 requests |
| Signed webhooks: real `POST /api/v1/webhooks/paystack`, HMAC-SHA512 over the raw body, de-duplication, school lookup, outcome service | The webhook body is a fixture of Paystack's documented shape, signed with the test secret |
| Posting service, ledger, journals, audit log | Single PostgreSQL 16.16 and a 2-vCPU sandbox; CI (postgres:16) is the second environment |

## 5. Review findings beyond the register

1. **Malformed JSON → 500** (fixed, F7). Found by the Payroll validation test. Affects every route, not just Payroll.
2. **Race losers got raw database answers**: approval lost as `409 CONFLICT "A record with this value already exists"`, payment lost as `409 DUPLICATE_POSTING`. Status was right, the message was meaningless to an approver (fixed, F6).
3. **Salaries payable offered as a remittance due** (fixed, F1).
4. **Wrong not-found entity** (fixed, F8).
5. Checked and found **correct**: no token → `401 TOKEN_MISSING` on all 20+ routes; no permission → `403 PERMISSION_DENIED` naming the permission; view ≠ create ≠ approve ≠ pay ≠ send ≠ reconcile; school A's token on school B's host → `403 TENANT_MISMATCH`, unknown host `404`; plan switch off → `403 FEATURE_NOT_AVAILABLE`; stored account numbers are encrypted and never returned; forged webhook → `401`, replayed webhook harmless; money is exact (`koboOut`).

## 6. Decisions raised (not changed: no product rule exists)

* **D1 — REM-040 stale inputs.** Today approval succeeds after the staff member's pay profile changed, with amounts from the old profile and **bank details from the new one**. Options: (a) record the profile id/version at calculation and refuse approval with a "calculate again" error, mirroring `PAYROLL_STALE_LOAN`; (b) freeze bank details at calculation. Recommended: (a). Pinned by a test; the decision changes that test.
* **D2 — staff without bank details.** `start` skips them, so the run can never reach PAID by transfers, and once any transfer is live manual payment (`RUN_HAS_TRANSFERS`) and reversal are both refused: a run can be stuck with paid and unpaid payslips and no allowed way to finish or undo it. Options: allow manual payment of the payslips that have no live transfer; refuse `start` until everyone is transferable; or an explicit "pay the rest manually" step. Pinned by the last Transfers test.
* **D3 — `paidById` semantics (F2).** `null` after a webhook-confirmed payment, the confirming person otherwise. A null `paidById` already occurs after a returned transfer reopens a run (REM-049), so consumers should already tolerate it. Confirm this is the wanted rule.
* **D4 — Salaries payable removed from the due list (F1).** Confirm nobody relies on seeing it there.
* **D5 — advisory-lock keys are not school-qualified** (carried over from R3.1): unchanged, UUID ids make a collision unrealistic.
* `GET /payroll/transfers/runs/:unknownRunId` returns `200` with an empty list (list-by-run semantics), not `404`. Left as is.

## 7. API contract changes (for the web client and other consumers)
* `POST …/transfers/runs/:id/start` → `totalKobo` is now a number while safe and an exact **digit string** above `Number.MAX_SAFE_INTEGER` (same rule as every other money field).
* New error `409 TRANSFER_AMOUNT_UNSUPPORTED` on start; `409 TRANSFER_ALREADY_LIVE` / `NOTHING_TO_SEND` on concurrent start/retry (previously `500`).
* `GET /payroll/remittances/due` content changes as in F1.
* `paidById` on a run may be `null` when a provider webhook confirmed the payment.
* New `400 INVALID_JSON`, `413 PAYLOAD_TOO_LARGE` for unreadable bodies (previously `500`).
* Approve / reverse / pay losing a race: `409 STALE_VERSION`.
* The web app was not changed; the web CI job is unaffected.

## 8. Rollback
No migration, no schema change, no configuration change. Reverting this PR restores the previous behaviour exactly. Nothing needs to be undone in a database.

## 9. Out of scope (per the issue)
Any other module, the Events lock (#101), UI, worker/pool configuration, a refactor of Payroll or Transfers, a live-provider test. R3.3 not started.
