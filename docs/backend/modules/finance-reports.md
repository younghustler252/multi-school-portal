# Finance Reports Module

> **Source snapshot:** refactor/modules at `c319313`, updated for R3.3 (Issue #187, REM-059..061). Test and measurement results are recorded on the R3.3 pull request (#224).

## Responsibility and boundaries

Finance Reports is a read-only reporting layer. It composes Ledger, Fees, Expenses and Payroll query services into consistent report tables and downloadable CSV files. It does not own financial records or post journals.

- Central report catalogue: report key, title, description, permission, plan feature, parameter schema and query builder.
- Report authorization and feature checks.
- Parameter validation and normalized table/summary output.
- CSV export with spreadsheet-formula defusing for text cells.
- Proprietor finance dashboard: cash, receivables, payables, advance payments, month-to-date, fiscal-year-to-date and current accounting period.
- Shared statement builders: trial balance, general ledger, income statement, balance sheet and cash flow.

## Runtime composition and route mount

Mounted under /api/v1/finance:
- GET /reports
- GET /reports/:key
- GET /reports/:key/export
- GET /dashboard

The report engine receives repositories/use cases for ledger balances and movements, cash book, expense report, creditors, fee ageing, collections and payroll summary. It also uses Finance Settings for fiscal-year start month. Each report definition performs its own permission and feature check in the engine.

## Report catalogue

| Report key | Permission | Plan feature | Parameters |
|---|---|---|---|
| trial-balance | finance.reports.accountant | finance.reports.accountant | asOf, includeZero |
| general-ledger | finance.reports.accountant | finance.reports.accountant | from, to, optional accountId |
| income-statement | finance.reports.accountant | finance.reports.accountant | from, to |
| balance-sheet | finance.reports.accountant | finance.reports.accountant | asOf |
| cash-flow | finance.reports.accountant | finance.reports.accountant | from, to |
| account-balances | finance.reports.view | modules.fees | optional asOf, moneyOnly |
| cash-book | finance.reports.view | modules.fees | accountId, from, to |
| expense-report | finance.reports.view | modules.expenses | from, to, groupBy |
| creditors | finance.reports.view | modules.expenses | optional asOf, vendorId |
| debtors-ageing | finance.reports.view | modules.fees | optional asOf, branch/class/term |
| collections | finance.reports.view | modules.fees | from, to, groupBy |
| payroll-summary | payroll.runs.view | modules.payroll | optional year |

finance.reports.export is a separate permission. The report engine checks it before export and then re-runs the report's own permission/feature checks.

The accountant report permission/feature is intended for trial balance, general ledger and financial statements. The catalogue uses the same string for RBAC permission and plan feature; the feature must exist in platform entitlement definitions or the report is denied as unavailable.

## Report engine contract

Every report definition includes a stable key, display title/description, RBAC permission, optional plan feature, Zod parameter schema and run function returning typed columns, rows and summary.

Execution order:
1. Resolve report key; unknown key returns not found.
2. Check caller's report permission.
3. Check plan feature if configured.
4. Parse/validate raw query parameters.
5. Execute the report builder using tenant-scoped repositories/use cases.
6. Reject if result rows exceed MAX_REPORT_ROWS (50,000). Line-by-line reports refuse earlier, from a count taken in the same database snapshot as the read (see Row policy).
7. Return key/title/generated timestamp/normalized params/columns/rows/summary.

CSV export requires export permission, then calls the same report execution path and serializes the returned table. Export format is currently CSV only. Filename is <report-key>-<to-or-asOf-or-generated-date>.csv.

## Financial statement calculations

- **Trial balance:** each account's natural balance is placed on its debit or credit side; total debit must equal total credit.
- **General ledger:** opening balance before from, ordered journal movements in the inclusive range, and running/closing natural balance per account.
- **Income statement:** income natural balance (credits less debits) minus expense natural balance (debits less credits) over the selected period.
- **Balance sheet:** assets, liabilities and equity as of a date. Surplus/deficit to date is included in equity; balance check compares total assets to liabilities plus equity.
- **Cash flow:** sums money-account balances at range start/end and groups money-in/money-out movements by source type. Internal transfers appear as both in and out, netting to zero.
- **Account balances:** current natural balance per account; optional money-only filter.
- **Cash book:** one money account's opening balance, movements and running/closing balance.
- **Expense report:** approved expense lines grouped by selected dimension; input VAT is not treated as expense because it posts to VAT Receivable.
- **Creditors:** unpaid vendor bills with ageing.
- **Debtors ageing:** outstanding student invoices by age bucket.
- **Collections:** confirmed fee receipts grouped by selected dimension, with payment and credit totals.
- **Payroll summary:** year/month runs with staff count, gross, deductions, net and total employer cost.

All monetary calculations remain BigInt. Report builders convert to JSON-safe kobo values using koboOut; values outside JavaScript's safe integer range are serialized as digit strings.

## CSV safety

The CSV serializer emits the same columns/rows as the report, formats kobo values as decimal naira text, quotes cells and escapes embedded double quotes. Text cells beginning with =, +, - or @ are prefixed with an apostrophe to prevent spreadsheet formula execution. Number/money/date cells remain typed values. Report builders must correctly classify user-controlled text as text.

## Proprietor dashboard

The dashboard is computed from posted journals on request. It returns cash across cash/bank/petty-cash/online-clearing accounts; fees receivable; accounts payable; advance payments; month-to-date and fiscal-year-to-date income, expenses and surplus; non-zero money accounts; and the current accounting period/status.

Fiscal year starts at finance.fiscal_year_start_month (default January). The dashboard uses the finance-zone business date from Ledger's date helper. It does not cache results.

## Persistence and migrations

Finance Reports has no dedicated write models or migrations. It reads JournalEntry/JournalLine/LedgerAccount/FinancePeriod, FeeInvoice/Payment/PaymentAllocation/Refund, Expense/ExpenseLine/ExpensePayment/Vendor, and PayrollRun/Payslip. Source records remain owned by their respective modules.

## Row policy

A report with more than 50,000 rows is refused with `400 REPORT_TOO_LARGE` (`details: { rows, max }`). Nothing is truncated.

| Report | Where the limit is applied |
|---|---|
| general-ledger | Journal-line count per account before any line is read; the read is also capped at limit + 1 |
| cash-book (JSON and export) | Journal-line count before any line is read, in one snapshot with the read (Issue #227) |
| creditors | Open-bill count before bills are loaded; the read loads only bills with something still owed, the same set |
| debtors-ageing | Owing-student count before invoices are loaded; invoices are then read in pages of 1,000 and summed per student |
| trial-balance, balance-sheet, income-statement, account-balances, cash-flow | Queries aggregate in SQL (per account or per source type) |
| payroll-summary | One year of runs |
| expense-report, collections | Grouped and summed in SQL; only the groups are loaded |

`general-ledger`, `cash-book`, `creditors` and `debtors-ageing` run the count and the read in one `REPEATABLE READ` transaction (`snapshot: true` in the catalogue). Rows committed in between are not visible to the read, so it loads no more than was counted. The transaction may last up to 120 s and holds one tenant pool connection.

The Ledger controller serves `GET /reports/cash-book` and `GET /reports/account-balances` (it is mounted first).

- `cash-book` uses `CashBookUseCase`, which refuses more than 50,000 lines with `400 REPORT_TOO_LARGE`. Nothing is paginated, so opening, running and closing balances are never partial. `GET /expenses/petty-cash` uses the same use case and has the same limit. No web code calls these endpoints.
- `account-balances` returns one row per chart-of-accounts entry, summed in SQL. Its size does not grow with transaction volume, so it has no extra limit.

Known limits of the policy:

- `collections` compares `paidAt` with 00:00 of the `to` date, so a payment stamped later on that day (online payments) is left out. This predates R3.3 and was kept unchanged.
- `debtors-ageing` still reads every open invoice of the counted students, but holds at most 1,000 invoices (each with at most 24 instalment lines) at a time, plus one summary per student. Total time grows with the number of invoices and must finish within the 120 s transaction.
- The Fees ageing and defaulters endpoints share the ageing arithmetic but are outside Finance Reports: they still read all open invoices at once.
- Creditor bills and ageing students have a unique final sort key (id). Two `expense-report` groups with the same total and the same label (for example two suppliers with one name) can also swap.

## Accountant entitlement (REM-061)

`finance.reports.accountant` is a BOOLEAN feature (requires `modules.fees`) that the default plan seed grants to Standard and Premium. It must stay **active** with **BLOCK** enforcement: an inactive definition is not enforced at all, and WARN lets ungranted plans through.

Default plans are created once and never overwritten, so the seed does not prove what a live plan holds. **No production data was read in R3.3.** An operator can check it with this read-only query on the public schema:

```sql
SELECT p.name, p."systemKey", p."isActive" AS plan_active, e."boolValue" AS granted,
       f."isActive" AS feature_active, f.enforcement
  FROM "Plan" p
  LEFT JOIN "FeatureDefinition" f ON f.key = 'finance.reports.accountant'
  LEFT JOIN "PlanEntitlement" e ON e."planId" = p.id AND e."featureKey" = 'finance.reports.accountant'
 ORDER BY p.name;
```

School-level overrides (`SchoolEntitlementOverride`) can grant or deny it independently of the plan.

## Tests

- `tests/finance/finance-reports-regressions.test.ts`: row policy, every catalogue definition, statement arithmetic and ordering, BigInt output, CSV.
- `tests/finance/finance-reports-http.db.test.ts`: real Express routes on PostgreSQL (gates, validation, figures, export, tenant isolation, read-only, row policy).
- `tests/finance/finance-reports-entitlements.db.test.ts`: registry, seed, plan grant and override behaviour.
- `tests/evidence/finance-reports-measure.ts`: before/after measurement, run by hand (not part of `npm test`).

### Measurement (CI, PostgreSQL 16, 120,000 journal lines, 3 runs each)

| Request | Baseline `c319313` | Baseline + route fix only | R3.3 |
|---|---|---|---|
| general-ledger, all accounts | 401, nothing runs | refused after loading 120,000 rows, 39.0 to 39.7 s | refused, 0 rows, 341 to 393 ms |
| cash-book export | 401, nothing runs | refused after loading 60,000 rows, 236 to 368 ms | refused, 0 rows, 28 to 29 ms |

Rows loaded is the reliable figure; timings are from one shared CI runner. The general-ledger baseline time also includes the old quadratic builder (one account, 40,000 lines, measured apart: 3,584 ms before, 24 ms after).

## Open items

- The limitations listed under Row policy.
- Live plan grants for `finance.reports.accountant` are unverified (operator check above).
- Dashboard output has no freshness or cache contract; it is computed from posted journals on each request.

## Source paths reviewed

- apps/api/src/modules/finance-reports/routes/report.routes.ts
- apps/api/src/modules/finance-reports/controllers/report.controller.ts
- apps/api/src/modules/finance-reports/dtos/report.dto.ts
- apps/api/src/modules/finance-reports/domain/report.types.ts
- apps/api/src/modules/finance-reports/domain/statements.ts
- apps/api/src/modules/finance-reports/domain/csv.ts
- apps/api/src/modules/finance-reports/services/report-catalogue.ts
- apps/api/src/modules/finance-reports/services/report-engine.service.ts
- apps/api/src/modules/finance-reports/usecases/report.usecases.ts
- apps/api/src/modules/finance-reports/repositories/statement.repository.impl.ts
- apps/api/src/modules/ledger/ledger.permissions.ts
- apps/api/src/modules/ledger/repositories/ledger-report.repository.impl.ts
- apps/api/src/modules/finance-settings/domain/finance-settings.ts
- apps/api/src/routes/index.ts
- apps/api/tests/finance/fee-reports.test.ts