# R3.2 Part 1 — Payroll and Salary Transfers: baseline audit, PostgreSQL + Express evidence, fixes and decisions

Issue #120 · Master Roadmap Stage 4 · Scope: Payroll (REM-037 to REM-043) and Salary Transfers (REM-044 to REM-050) only.
Base: `refactor/modules` @ `6a315106` (PR #119 / R3.1 merged). Nothing from R3.1 is repeated or weakened: the adapter-level advisory-lock proof in `payroll-advisory-locks.db.test.ts` is untouched; this PR checks the same invariants one level up, through HTTP.

## 1. How this was done

1. **Baseline audit first.** Each REM entry was compared with the *current* source and migrations, not with the register's "Resolution" text (which refers to older branches). Anything already fixed was only **verified**, never re-implemented.
2. **Real evidence.** New tests run against a real PostgreSQL tenant schema (every tenant migration applied) *and* the real Express app (`src/app.ts`, exactly what the server runs) over a real socket: real request context, `authenticate`, tenant resolution by `Host`, validation, RBAC (`SchoolRole` / `SchoolRolePermission` rows), the plan feature gate (`Subscription` / `PlanEntitlement` rows), controllers and the error handler. Shared setup: `tests/helpers/finance-http-world.ts`.
3. **Reproduce, then fix.** A fix was written only where a test failed on the unchanged baseline. Every fix below has a "before" failure and an "after" pass.
4. **Review pass.** While building the HTTP matrix, anything that looked inappropriate (wrong status, wrong message, misleading list, unsafe default) was checked the same way. Findings are in section 5.

## 2. Baseline audit: REM-037 to REM-050

Legend: **Verified** = already correct on the baseline, now proven on PostgreSQL + HTTP. **Fixed** = defect reproduced on the baseline, then fixed. **Raised** = real gap, product rule not established, behaviour pinned by a test and a decision requested (nothing invented). *Both gaps raised in the first version of this PR were then decided by the product owner (PR comment, 2026-12-16) and are now implemented: see section 6.*

| REM | Register claim | Baseline finding | Disposition | Evidence (in `payroll-r32` / `salary-transfers-r32` `.db.test.ts`) |
|---|---|---|---|---|
| 037 One live run per month | partial unique index | Present (migration `20261115090000`), `CreateRun` maps `P2002` | **Verified** | index definition read from `pg_indexes`; 6 concurrent `POST /payroll/runs`: one `201`, five `409 PAYROLL_RUN_EXISTS`; cancel then replace, history kept; **migration safety**: with the index dropped and two live runs for one month the migration raises *"duplicates exist for 2001-03 (2 runs)"*, creates no index and changes no data, and succeeds once a person cancels one |
| 038 Approval threshold | used gross + employer cost | Fixed already (`run.employerCostKobo`) | **Verified** | cost exactly at threshold → two different approvers; threshold − 1 → one; a threshold between the run's cost (260000) and the old double-counted figure (510000) needs only one; maker-checker `403 SELF_APPROVAL_NOT_ALLOWED` and the school switch |
| 039 Profile replacement | transaction + lock | Present (R3.1 proved the lock) | **Verified** | a change that fails *part-way* (duplicate component) leaves the old profile open and creates nothing; 5 simultaneous changes with different dates leave exactly one open profile and no overlap, losers refused by the date rule |
| 040 Stale calculation inputs | approval reads current profile | **Not implemented** | **Fixed (decision 1 approved)** | baseline: approval succeeded with amounts from the old profile and bank details from the new one. Now `409 PAYROLL_STALE_INPUTS` (section 6); replaced profile, changed pay, a changed component posting account and a newly payable person all block; calculating again approves |
| 041 Remittance balance read under lock | lock before balance read | Present (R3.1) | **Verified** | two simultaneous `POST /payroll/remittances` for the whole liability: `201` + `400 REMITTANCE_ACCOUNT_INVALID`, owed ends exactly 0 |
| 042 Due list vs component setup | mismatch | **Real, and worse than the register says** (below) | **Fixed** | tax payable and a general liability missing from due; salaries payable listed |
| 043 HTTP + Postgres tests | missing | Missing | **Done** + defects found (section 5) | 25 Payroll tests: 401, 403 with the permission named, per-action permission matrix, tenant mismatch, feature switch, validation, money contract, OWN/ALL payslip scope |
| 044 Run reversal/pay vs transfers | guard + lock | Present | **Verified** | reversal refused (`409 RUN_HAS_TRANSFERS`, nothing voided) in PENDING, SENDING, PROCESSING, UNKNOWN and SUCCESS; manual pay refused; **race windows**: reverse vs start (3 rounds) and manual pay vs start (2 rounds) never both win and always end consistent; all-cancelled runs can be reversed |
| 045 Reconcile with sending off | reconcile not gated | Present | **Verified** | platform switch off + school switch off: start/send/retry `409 TRANSFERS_DISABLED` (message says which switch); reconciling the UNKNOWN transfer still works and settles it |
| 046 Attribution | initiator recorded as payer | **Real** | **Fixed (decision 3 accepted)** | run `paidById` equalled the person who started the transfers although the provider/reconcile confirmed it |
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
| F9 decision 1 | approval recomputes the run from today's pay profiles and loans and compares it with the stored calculation, line by line including each line's type and its expense and liability accounts; see section 6 | `run.usecases.ts`, `payroll.errors.ts`, `payroll.repositories(.impl).ts` |
| F10 decision 2 | manual-payment path for payslips that cannot be paid by transfer, plus the integrity guards it needs (section 6) | `manual-payment.usecases.ts` (new), `transfer.dto/routes/controller/container`, `run.usecases.ts`, `payroll.repositories.impl.ts`, `transfer-outcome.service.ts` |
| F11 final sign-off | the run's own `paidOn`, `paidFromAccountId` and `paymentReference` are derived from the payments actually recorded, not from today and a fixed "bank transfers" label (section 6, decision 2) | `payroll-settlement.ts` (new), `transfer-outcome.service.ts`, `run.usecases.ts`, `salary-transfer.repository(.impl).ts` |
| F8 message | a missing payroll run in transfers said "Salary transfer not found"; now "Payroll run not found" | `transfer.usecases.ts` |

**No schema or migration changes.** `tests/finance/support/payroll-world.ts` (in-memory world) gained one new repository method, and `tests/finance/support/transfers-world.ts` gained `settlementsByRun` (section 6, decision 2).

## 4. Evidence

**Before (baseline defects).** New files on the *unchanged* `src/` of the first version of this PR: Payroll 20 pass / **5 fail**; Transfers 23 pass / **5 fail**. The failures were the defects in section 3: REM-042 ×2, approval race, payment race, malformed JSON (Payroll); REM-046, retry race, REM-047, REM-048, malformed-JSON-shaped validation (Transfers). The 4-way concurrent **start** failed with `500` in one baseline run and passed in another: before the fix it is timing-dependent; the retry race fails consistently; after the fix both are deterministic. The later concurrency fixes were each shown the same way: removing the lock (or reverting the use case) fails the matching new tests. The same was done for the posting-account comparison: with the comparison reverted, 6 of the 8 tests in `payroll-component-accounts.db.test.ts` fail (the five account-change cases and the interleaved refusal) and the other 2 (the control and the case where the change waits) pass, as they should. And for the run-level payment record: with the completion and whole-run payment reverted to the previous behaviour, all 8 tests in `payroll-run-settlement.db.test.ts` fail; the run of the all-manual case dated 20 January was stored as paid on the current day, with reference `bank transfers` and no account (the control's run-level assertions already held there and fails only on the new audit field).

**Final evidence (this head).**

| Suite | Result |
|---|---|
| `payroll-r32.db.test.ts` (PostgreSQL + Express; includes the profile and calculation races) | 37/37 |
| `salary-transfers-r32.db.test.ts` (PostgreSQL + Express, provider fixtures; includes manual payments) | 36/36 |
| `payroll-inputs-race.db.test.ts` (loan / component / staff / reversal vs approval) | 8/8 |
| `payroll-component-accounts.db.test.ts` (component expense / liability account changes vs approval: sequential regressions for every component type, a control, and both interleavings) | 8/8 |
| `payroll-run-settlement.db.test.ts` (run-level payment record after an all-manual run, a run paid whole after hand payments, and a mixed transfer / manual run in both completion orders, with a returned transfer; PostgreSQL + Express; all 8 fail on the code before the fix) | 8/8 |
| `payroll-settlement.test.ts` (the pure rule for the run-level paidOn / account / reference) | 9/9 |
| `payroll-payment-race.db.test.ts` (whole-run vs per-payslip payment, both orders, and two manual payments of one payslip; two of the three fail on the unfixed code) | 3/3 |
| `payroll-advisory-locks.db.test.ts` (R3.1, unchanged) | 19/19 |
| existing finance, staff and events suites (in-memory and PostgreSQL) | 1149/1149 |
| Full API suite and typecheck | 2500/2500 passing, 0 failed, 0 skipped (177 test files, run locally in batches), typecheck and the connection-budget check clean; the CI run on the PR head is recorded in the PR conversation |

The full-suite count changed as tests were added (2390 baseline before this work, 2443, 2451, 2462, 2472, 2475 on the CI run for the payment-lock fix, 2483 with the posting-account tests, and 2500 with the run-settlement tests); only the final CI run on the head counts, and an intermittent timeout in an unrelated R0.6 worker-retry test was seen once in CI and passed on re-run of the same head.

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

## 6. Product decisions (confirmed by the product owner) and how they are implemented

### Decision 1 — REM-040 stale inputs: implemented
**Rule:** a run can only be approved while it still matches what it was calculated from. **No schema change** (the committed Prisma client cannot be regenerated offline, and `Payslip.snapshot` cannot hold a calculation record because the API treats any non-null snapshot as a frozen, approved payslip). The calculation itself is the snapshot: the stored payslips (amounts and lines).

**What approval checks.** At approval (the first or only approval, before anything is recorded) the run is recomputed from today's pay profiles, loans and staff eligibility and compared, per staff member. Any difference is `409 PAYROLL_STALE_INPUTS` with `details.changes = [{staffId, reason}]`: nothing is approved, no accrual is posted, no payslip number is taken. Workflow: reject the run, calculate again, submit, approve.

| Reason | Meaning | Answer |
|---|---|---|
| `NO_LONGER_PAID` | a paid person no longer has an effective, active profile (deactivated, profile ended) | `PAYROLL_STALE_INPUTS` |
| `NOT_IN_RUN` | someone is now payable who has no payslip in the run | `PAYROLL_STALE_INPUTS` |
| `PAY_PROFILE_REPLACED` | the effective profile version was **created after** the run was calculated (this is how bank details change: a new version, never an edit) | `PAYROLL_STALE_INPUTS` |
| `PAY_CHANGED` | gross, employer contribution or any non-loan line differs (component value, override, switched-off component, or a component's expense or liability account) | `PAYROLL_STALE_INPUTS` |
| `NEW_LOAN` | a loan became payable after the calculation | `PAYROLL_STALE_INPUTS` |
| `LOAN_CHANGED` | a loan on the payslip is still due with a different instalment (for example a reversal gave balance back) | `PAYROLL_STALE_INPUTS` |
| `LOAN_REMOVED` | a loan on the payslip is simply gone (cancelled or finished) | `PAYROLL_STALE_LOAN` (the established answer, kept) |

**What a line is compared on.** Each non-loan line is compared on its kind, component, loan, **type** (earning, deduction or employer contribution), amount and both **posting accounts** (expense and liability), in a deterministic order. The accounts matter because approval books the accrual to the accounts stored on the payslip lines, which were copied from the component when the run was calculated: a component whose expense or liability account changed after the calculation is refused (`PAY_CHANGED`), never approved and accrued to the old account. Loans are compared per loan as the table above says.

**Concurrency: calculation and approval are atomic against every input.** Validating is only half of it: something could still change an input between the check and the freeze. One school-wide transaction-scoped advisory lock, `payinputs:<schoolId>` (`src/modules/payroll/services/pay-inputs-lock.ts`, one definition, injected), covers **the calculation, the approval and every writer of an approval input**:

| Mode | Who | Why it is an input |
|---|---|---|
| **exclusive** | payroll **calculation** | reads every input and stamps `calculatedAt` in one transaction under the lock, so a change either is in the calculation or waits and is a change *after* it |
| **exclusive** | payroll approval | validates and freezes under the lock; nothing below can change meanwhile |
| shared | pay-profile change | salary, bank details, component assignment |
| shared | **loan** creation and cancellation | decide the repayment deducted from net pay |
| shared | **run reversal** | restores loan repayments, which changes what another run deducts |
| shared | **pay-component** update and activate/deactivate | value, bands, accounts, and whether it applies |
| shared | **staff** deactivation and reactivation | decide who is paid (`isActive`) |

Writers take the shared lock as the **first statement of their own transaction** (so it is held until their change commits) and do not wait for each other, only for a calculation or approval; an approval waits for any uncommitted writer. The frozen payslips use the very reads that were validated (bank details, and staff name, employee id and designation); nothing is re-read after validation. Each loan repayment is also a conditional update (`ACTIVE`, sufficient balance), kept as defence in depth.

**Tests.** `payroll-inputs-race.db.test.ts` (8), `payroll-component-accounts.db.test.ts` (8) and the profile, calculation and writer races in `payroll-r32.db.test.ts`, on real PostgreSQL + Express, with the interleaving forced by a table lock and `pg_locks`, no sleeps. For loans, components (value and switch-off) and staff deactivation, **both directions**: (A) the change fired after approval validated must wait, and the approved payslip is exactly the validated state; (B) an approval fired during an uncommitted change must wait, then refuse with `PAYROLL_STALE_INPUTS` naming who and why, leaving the run waiting with nothing numbered or frozen. Also a run reversal that waits for an approval, and a profile change that waits for a calculation. **Mutation-checked:** removing the loan, component, staff, reversal or calculation lock, or the new-loan detection, each fails the matching tests. **Posting accounts** (`payroll-component-accounts.db.test.ts`): for an earning (expense account changed, and cleared back to the default), a deduction (liability account) and an employer contribution (expense account and liability account, each on its own), a run is calculated and submitted, the account is changed, and approval must answer `409 PAYROLL_STALE_INPUTS` (`PAY_CHANGED`, naming the staff member) with the run still waiting, no payslip numbered or frozen and no accrual journal; after reject and a new calculation the approval succeeds and the journal totals show the amount on the new account and nothing on the old one. A control (a rename and the same accounts sent again) is not stale. Both directions of the lock are also proved for an account change: fired after approval validated, it waits, the accrual is booked to the validated account and the change lands afterwards; uncommitted when an approval is fired, the approval waits and then refuses. Removing the type and account fields from the line comparison fails 6 of these 8. In-memory tests cover the reasons and the unchanged-inputs approval.
**Not given a dedicated race test:** staff **reactivation** and loan **cancellation** (they share the lock line of their tested counterparts), and pay-component **creation/deletion** (a new or unassigned component cannot affect a run; deleting an in-use one is already refused).

### Decision 2 — manual payment for payslips that cannot be paid by transfer: implemented
`POST /api/v1/payroll/transfers/runs/:runId/manual-payments` · permission **`payroll.runs.pay`** (the permission that already allows paying a run by hand) · plan feature `modules.payroll`.
Body (strict): `{ payslipIds: [1..200 unique], accountId, reference (required, 3-100 chars), paidOn? (not future, not before the month), note? (<=500) }`.

**Eligibility (a payslip is refused unless ALL hold):** run is `APPROVED`; payslip is `FINAL` with net pay > 0; it has **no live transfer** (pending, sending, processing, unknown, paid); and its staff member has **no usable bank details**. A payslip that *can* be paid by transfer is refused (`CAN_BE_PAID_BY_TRANSFER`): this path never bypasses transfers. **All or nothing:** if any listed payslip is not eligible, nothing is paid and `409 MANUAL_PAYMENT_NOT_ALLOWED` names each problem (`NOT_IN_THIS_RUN`, `ALREADY_PAID`, `NOTHING_TO_PAY`, `HAS_LIVE_TRANSFER`, `CAN_BE_PAID_BY_TRANSFER`).
**What it does, in one transaction under the run's row lock** (the lock start and reverse use; eligibility is re-checked inside it): one journal per payslip (Dr Salaries payable for that person, Cr the chosen money account; key = the payslip, so it can only ever post once), the payslip changes `FINAL` -> `PAID` with the reference as evidence (compare-and-set), and the person who did it is the journal actor.
**Afterwards:** when the last unpaid salary of the run is settled (confirmed transfer or by hand) the run becomes `PAID` through the same completion transfers use, attributed to the person who completed it, and its own payment record is derived from the payments actually recorded (next paragraph). **Audit:** `payroll.payslips.manually_paid` (payslips, staff, total, account, date, reference, note, actor) and, on completion, `payroll.run.paid` with `confirmationSource: "manual"`.

**The run's own payment record (final review finding, fixed).** A run has one `paidOn`, one `paidFromAccountId` and one `paymentReference`, but it can be settled by several payments with different dates, accounts and references. Completion used to write `paidOn` = today, `paymentReference` = `"bank transfers"` and an account taken only from successful transfers, so a run paid entirely by hand on another date claimed bank transfers, today and no account. The fields now describe the **whole settlement**, derived from what was recorded (each confirmed transfer's journal, and each payslip paid by hand: its journal's date and money account and the reference it was paid with; a returned transfer is not a settlement). One rule, `payroll-settlement.ts`, used both by the completion in `transfer-outcome.service.ts` (a confirmed transfer or a payment by hand finishing the run) and by paying the whole run (`PayRunUseCase`) when some payslips were already paid by hand:

| Field | Rule |
|---|---|
| `paidOn` | the day the run became fully paid: the **latest date of its payments** (each payment keeps its own date on its journal) |
| `paidFromAccountId` | the account when **every** payment used the same one, otherwise `null` (there is no single account to name) |
| `paymentReference` | all by confirmed transfers: `bank transfers` (unchanged) · all by hand with exactly one reference: **that reference, as entered** · all by hand with several references (or one missing): `manual payments (see payslips)` · transfers **and** by hand: `bank transfers and manual payments (see payslips)` (never just `bank transfers`) |

The run-level fields cannot hold a per-payment breakdown, so the `payroll.run.paid` audit entry carries it: `via` (`bank transfers`, `manual payments` or `bank transfers and manual payments`), the three run-level values, and `settlement` (number of transfers and of hand payments, the distinct accounts, dates and references). Each payslip keeps its own reference (`bank transfers`, or the one it was paid with); in a run paid only by hand a payslip with nothing to pay gets no reference. A person's own reference is never rewritten; `bank transfers`, `manual payments (see payslips)` and `bank transfers and manual payments (see payslips)` are the only reserved wordings. A payslip's `paidAt` is when the payment was **recorded**; the day the money was paid is the date on its payment journal. Returning a transfer reopens a run whose settlement included transfers (`bank transfers` **or** the mixed wording, so a returned salary in a mixed run is not left shown as paid), clears the run's payment fields and leaves the hand payments paid; paying again recomputes the record. No schema change: the repository gained `settlementsByRun` (one query over the payment journals and the confirmed transfers of the run).
**Integrity guards this required (without them the path would double-pay or corrupt the books):**
* paying the whole run by hand now pays **only the payslips still unpaid** (it used to pay all), and it does so **under the same run lock** (`salaryTransferRepository.lockRun`, a `SELECT ... FOR UPDATE` on the run) that per-payslip manual payment and starting transfers use. It is the first statement of its transaction; the run, its status, live transfers and the unpaid set are all re-read under that lock. This matters because a payslip paid by hand changes the payslip but **not the run's status or version**, so the run's compare-and-set cannot see it. Without the lock, a whole-run payment that loaded the run before a manual payment committed would post that payslip a second time (final review finding, fixed). Whichever request takes the lock first, the other reloads and sees the result: tests `payroll-payment-race.db.test.ts` force both orders on PostgreSQL (the lock holder is stopped at its journal write, the other request must be seen queued on the run's row lock in `pg_stat_activity`), plus two manual payments of one payslip; on the unfixed code both orders fail;
* a run with a payslip already paid cannot be reversed: `409 RUN_HAS_PAYMENTS`;
* marking a run's payslips paid no longer touches payslips already paid by hand (it overwrote their reference);
* transfer safeguards are untouched: with live transfers, whole-run payment and reversal still answer `RUN_HAS_TRANSFERS`.
**Not covered / limitation:** there is no way to *undo* a manual payment (a correction is a ledger adjustment outside this slice); a payslip whose transfer FAILED but who has bank details must be retried, not paid by hand.
Tests (Transfers, 8; the run-level record has its own 8 + 9 in `payroll-run-settlement.db.test.ts` and `payroll-settlement.test.ts`): transfers + skip, runs stays waiting and guarded; permissions, required evidence, strict body, bad account/date, nothing paid on refusal; eligibility and all-or-nothing; a person with bank details refused; successful payment (evidence, actor, journal once, audit); duplicate and 3-way concurrent requests (one 200, one journal); run PAID with each payslip keeping its own reference; reversal and whole-run payment guards.

### Decision 3 — REM-046 attribution: accepted and extended
The initiator stays on each transfer (`initiatedById`); `paidById` and the payment journal name whoever triggered the confirmation, and are **null** for a provider webhook (no signed-in user). The audit trail now also says what confirmed it: `payroll.run.paid` carries `confirmationSource` (`webhook`, `reconcile`, `response`, `manual`) and, for a webhook, the actor is the system (`SYSTEM_PAYROLL_TRANSFERS`, actor type `system`). Tests assert both.

### Decision 4 — REM-042 Salaries payable excluded: accepted
Kept out of Remittances Due (settled through payroll). No change beyond what is already in F1.

### Still open (not part of these decisions)
* Advisory-lock keys are not school-qualified (carried over from R3.1): unchanged, UUID ids make a collision unrealistic.
* `GET /payroll/transfers/runs/:unknownRunId` returns `200` with an empty list (list-by-run semantics), not `404`.

## 7. API contract changes (for the web client and other consumers)
* `POST …/transfers/runs/:id/start` → `totalKobo` is now a number while safe and an exact **digit string** above `Number.MAX_SAFE_INTEGER` (same rule as every other money field).
* New error `409 TRANSFER_AMOUNT_UNSUPPORTED` on start; `409 TRANSFER_ALREADY_LIVE` / `NOTHING_TO_SEND` on concurrent start/retry (previously `500`).
* `GET /payroll/remittances/due` content changes as in F1.
* **New** `POST /payroll/transfers/runs/:runId/manual-payments` (permission `payroll.runs.pay`); new errors `409 PAYROLL_STALE_INPUTS`, `409 MANUAL_PAYMENT_NOT_ALLOWED`, `409 RUN_HAS_PAYMENTS`. `POST /payroll/runs/:id/approve` can now answer `PAYROLL_STALE_INPUTS`: the client should offer "reject and calculate again".
* `POST /payroll/runs/:id/pay` pays only unpaid payslips; `payroll.run.paid` audit rows gain `confirmationSource`.
* `paidById` on a run may be `null` when a provider webhook confirmed the payment.
* New `400 INVALID_JSON`, `413 PAYLOAD_TOO_LARGE` for unreadable bodies (previously `500`).
* Approve / reverse / pay losing a race: `409 STALE_VERSION`.
* The web app was not changed; the web CI job is unaffected.

## 8. Rollback
No migration, no schema change, no configuration change. Reverting this PR restores the previous behaviour exactly. Nothing needs to be undone in a database.

## 9. Out of scope (per the issue)
Any other module, the Events lock (#101), UI, worker/pool configuration, a refactor of Payroll or Transfers, a live-provider test. R3.3 not started.
