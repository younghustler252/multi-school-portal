# Analytics query plans (R5.1 Part 2)

> **Status:** measured evidence for the five Part 2 reports, captured with `auto_explain` (`log_analyze`, `log_buffers`, `log_min_duration = 0`) on the exact SQL Prisma sends. No tenant index or migration is part of Part 2. One index is **proposed for separate review** (section 4); it is not required by this evidence.

## 1. Method and limits

- Local PostgreSQL 16 on one CPU core, a freshly created tenant schema, `ANALYZE` run after loading. Reports were run through the real repository and use cases (school-wide and branch scope), one run each, with warm caches (`shared read = 0`).
- **Fixture A (one term):** 10,000 students (60% / 25% / 15% over three branches), 17,500 enrolments (25% first recorded in the window), **430,000 attendance rows** (weekdays 3 Aug to 30 Sept), 400 staff, 4 holidays. The reporting window (1 Sept to 1 Oct) and its previous period cover essentially the whole attendance table.
- **Fixture B (five terms of history):** fixture A plus 1.4M older attendance rows: **1,830,000** attendance rows.
- This is a synthetic, evenly distributed fixture on a laptop-class machine. It is evidence about plan shape and order of magnitude, **not** a production benchmark. Re-run on production-shaped data before relying on the figures.

## 2. Fixture A results (430,000 attendance rows)

| Report | Wall time | Statements | Total DB time\* | Main plan nodes |
|---|---|---|---|---|
| students, school-wide, month | 85 ms | 5 | 6 ms | Seq Scan Student (10k rows, 147 buffers) |
| enrolments, school-wide, month, daily series | 396 ms | 7 | 188 ms | Seq Scan Enrolment + Student (first-enrolment `EXISTS` / `NOT EXISTS`), largest statement 91 ms |
| enrolments, branch scope, month | 82 ms | 7 | 68 ms | same shape, smaller |
| staff, school-wide, month, weekly series | 32 ms | 7 | 0.8 ms | Seq Scan Staff (400 rows), grouped by join date in the database |
| attendance, school-wide, month, daily series | 655 ms | 10 | 1,148 ms | Seq Scan Attendance (5.3k buffers): 3 per-branch statements of about 275 ms each (join Class), 1 daily group of 148 ms |
| attendance, branch scope, month | 178 ms | 6 | 142 ms | Bitmap scan on Attendance using the existing `(classId, date)` index |
| attendance, school-wide, 86 days | 609 ms | 9 | 1,419 ms | Seq Scan Attendance, 3 per-branch statements of about 415 ms |
| overview, school-wide, month | 229 ms | 11 | 213 ms | Seq Scan Attendance (about 100 ms) plus the student and enrolment shapes above |

\* Statements inside one report run partly in parallel, so DB time can exceed wall time.

**Reading:** students, staff and enrolments are small (under 100 ms of the largest statement). Attendance dominates. The sequential scan is the right choice in fixture A because the window covers almost every row, so no index can help there.

## 3. Fixture B results (1.83M attendance rows), without and with a candidate index

| Attendance report | Wall, no new index | Wall, with `Attendance(date)` | Notes |
|---|---|---|---|
| school-wide, month, daily series | 1,604 ms (DB 2,974 ms) | 582 ms (DB 1,139 ms) | the index replaces the sequential scan |
| branch scope, month | 212 ms | 159 ms | already uses the existing `(classId, date)` index |
| school-wide, 86 days | 1,539 ms (DB 3,247 ms) | 1,391 ms (DB 3,053 ms) | the planner keeps scanning: the index does not help a wide range |

Observations: the per-branch breakdown originally issued one grouped query per branch (each joining `Class`). After review it is one grouped read by class and status plus a small class-to-branch lookup, so the number of queries no longer grows with the number of branches and one report cannot hold a school's whole tenant pool (5 connections by default). **The timings in this file were measured before that change and have not been re-measured** on the 430k / 1.83M fixtures; the by-branch work should now be no slower, but that is not shown here.

## 4. Conclusion and proposal

- **No index or migration is added in Part 2.** The slowest report on the largest fixture was about 1.6 s wall for a school-wide month with a daily series, within what a dashboard tolerates; plan limits bound the range (`maxDateRangeDays`), and branch-scoped callers already use an existing index.
- **Proposal for separate review (not included):** `@@index([date])` on the tenant `Attendance` table. Measured benefit: about 65% off the school-wide month case at 1.83M rows; none for an 86-day range. It would have to be created in every tenant schema, so it should be justified by measurements on production-shaped data and shipped as its own narrowly reviewed migration.
- Not measured: concurrent load, cold caches, skewed data, very large schools (more than 2M attendance rows), and the Part 3 reports.

## 5. Reproducing

Seed a tenant schema with the volumes above (SQL `generate_series` inserts), `ANALYZE`, then `ALTER DATABASE <test db> SET session_preload_libraries = 'auto_explain'` with `auto_explain.log_min_duration = 0`, `log_analyze = on`, `log_buffers = on`, open new connections, run each report through `SchoolAnalyticsUseCases`, and read the plans from the PostgreSQL log (a marker query such as `SELECT 'MARK_x'` separates reports).

## Part 3 plans (finance, academics, branch attendance)

Measured on PostgreSQL 16 with `EXPLAIN (ANALYZE, BUFFERS)` on a local fixture: 120,000 payments (6,000 reversed) with 129,000 journals and their lines, 120,000 invoices, 114,000 allocations, 3,000 paid refunds, 400 result sheets with 200,000 grades, 400,000 attendance rows in 40 classes and 4 branches. Single connection, warm cache, `ANALYZE` run. These are not the larger 1.83M-row fixtures; **re-measure at that volume before relying on them for the biggest schools.**

| Query | Time | Plan |
|---|---|---|
| finance received (one month) | 68 ms | bitmap scan on `JournalEntry_entryDate_idx` (11,700 journals), hash join to a scan of all payments |
| finance reversed (both forms) | 23 ms | `JournalEntry_sourceType_sourceId_idx` and the date index, then primary-key lookups |
| finance refunded | 6.5 ms | date index, hash join to refunds |
| finance invoiced (one month) | 41 ms | parallel sequential scan of `FeeInvoice` (no index on `issueDate`) |
| finance collection cohort | 96 to 100 ms (warm, three runs) | one scan of the month's invoices, then `PaymentAllocation_invoiceId_idx` and the payment's primary key per invoice, then an index-backed anti join on `JournalEntry_reversalOfId_key` (the PR #127 P2 fix: allocations of a payment whose journal was reversed in the ledger are not collected). Measured with 2,001 ledger reversals in the fixture; without the exclusion the same query took about 77 ms. The first form (a grouped subquery over all allocations) took 290 ms and read every allocation; it was replaced. A cold-cache first run of the new form took 3.4 s once and is not representative |
| finance outstanding now | 12 ms | `FeeInvoice_status_dueDate_idx` |
| academics grades by class-subject and grade | 124 ms | parallel scan of `Grade` joined to the 400 sheets |
| attendance by branch, new form (all branches in one grouped read) | 257 ms | parallel scan of `Attendance`, hash join to `Class` |
| attendance by branch, previous form (per branch) | about 126 ms per branch, so about 500 ms for 4 branches | the same scan repeated once per branch |

**Decisions.** No index was added: nothing measured is slow enough at this size to justify the write cost. The two candidates, `FeeInvoice(issueDate)` and `Grade(termId)`, should be revisited only if a larger fixture shows them dominating. The by-branch attendance form added in review is faster in total than the per-branch form and uses two connections' worth of work instead of one query per branch; the figures in the section above were measured before that change.

## S4 subscription and revenue queries (R5.2.4)

No index, migration or schema change is made in S4. The statements read `Subscription`, `School`, `Plan`, `SubscriptionInvoice`, `PaymentAttempt` and `CapturedPaymentException` once per request. Existing indexes that apply: `Subscription(schoolId, status)`, `SubscriptionInvoice(schoolId, createdAt)`, `(status, dueDate)`, `PaymentAttempt(invoiceId)`, `CapturedPaymentException(status, createdAt)`. `SubscriptionInvoice.paidAt` and `issuedAt` have no index, so P-9 and P-10 filter the invoice table by status and range with a scan; that is acceptable at pre-production volumes. The CI database run prints the first plan line of each statement as `S4_QUERY_PLAN`; those are tiny-table observations and say nothing about production scale. **If a larger fixture shows P-9/P-10 dominating, an index on `SubscriptionInvoice(status, paidAt)` / `(issuedAt)` is a candidate for a separate follow-up issue; none is added here.**

