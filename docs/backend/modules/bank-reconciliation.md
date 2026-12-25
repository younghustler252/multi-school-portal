# Bank Reconciliation Module

> **Source snapshot:** `refactor/modules`, reviewed 2026-11-06. This guide documents statement import, matching, journal creation from bank lines, month sign-off and reopen behavior. Test sources and migration SQL were inspected but not executed.

## Responsibility and boundaries

Bank Reconciliation compares a bank's statement lines with journal lines on a bank/online-clearing ledger account. It owns:

- CSV/manual statement import, parsing, deduplication and statement history.
- Bank-line and book-line queries.
- Suggested and automatic matching.
- Manual one-to-many/many-to-one matching groups.
- Creating missing book entries for bank charges/interest and clearing historical book entries.
- Monthly reconciliation summary, sign-off and reopen.
- Locking dates up to the latest completed reconciliation.

Ledger remains the source of truth for book balances and journals. Reconciliation reads journal lines and creates missing entries only through the shared Ledger `PostingService`. Finance Settings supplies automatic-match date tolerance and whether unreconciled accounts block period close.

## Runtime composition and route mount

Mounted at `/api/v1/finance/reconciliation`. The module requires:
- Ledger: posting service, account repository and finance periods.
- Finance Settings: reconciliation tolerance.
- Audit.

Every route authenticates, establishes tenant context, checks the route permission and requires feature `finance.bank_reconciliation`.

## HTTP endpoints

All paths below are relative to `/api/v1/finance/reconciliation`.

| Method | Path | Permission | Behavior |
|---|---|---|---|
| GET | `/accounts` | `finance.bank_reconciliation.view` | Bank/online-clearing account overview |
| GET | `/statements` | `finance.bank_reconciliation.view` | List imported statements |
| POST | `/statements` | `finance.bank_reconciliation.import` | Import CSV text or pre-parsed lines |
| DELETE | `/statements/:id` | `finance.bank_reconciliation.import` | Delete statement only when no lines matched and period unlocked |
| GET | `/bank-lines` | `finance.bank_reconciliation.view` | Bank statement lines |
| GET | `/book-lines` | `finance.bank_reconciliation.view` | Journal lines on selected account |
| GET | `/suggestions` | `finance.bank_reconciliation.view` | Suggested match pairs |
| POST | `/auto-match` | `finance.bank_reconciliation.match` | Apply unambiguous suggestions |
| POST | `/matches` | `finance.bank_reconciliation.match` | Manual group match |
| DELETE | `/matches/:id` | `finance.bank_reconciliation.match` | Remove match/clear group |
| POST | `/bank-lines/:id/entry` | `finance.bank_reconciliation.post` | Create missing journal for a bank line and match it |
| POST | `/book-lines/clear` | `finance.bank_reconciliation.post` | Clear selected unmatched book lines with reason |
| GET | `/summary` | `finance.bank_reconciliation.view` | Reconciliation summary for account and period |
| GET | `/reconciliations` | `finance.bank_reconciliation.view` | List completed reconciliations |
| POST | `/reconciliations` | `finance.bank_reconciliation.complete` | Complete month |
| POST | `/reconciliations/:id/reopen` | `finance.bank_reconciliation.complete` | Reopen latest month with reason |

Permissions are ALL-scope STAFF-only. Import, match, post, and complete/reopen are separate permissions. Posting/clearing and sign-off/reopen are sensitive. The module is plan-gated by `finance.bank_reconciliation`.

## Statement import and CSV parsing

A statement import targets one active reconcilable money account: BANK or ONLINE_CLEARING. Cash and petty-cash accounts are rejected.

The API accepts either:
- `csv`: raw CSV text, up to 8 MB.
- `lines`: 1–5,000 already parsed line objects.

Both cannot be supplied together. Each line has date, description, optional reference, signed amountKobo and optional running balance. Amounts are whole kobo BigInt; money in is positive, money out negative, zero is rejected/skipped.

CSV parser behavior:
- Detects comma, semicolon or tab delimiter.
- Searches the first 40 rows for a recognized date + amount/debit/credit header; preamble rows are allowed.
- Supports date-first DD/MM/YYYY, ISO YYYY-MM-DD and abbreviated month formats.
- Parses naira strings to whole kobo with string arithmetic, not floating point.
- Supports one signed Amount column or separate Debit/Credit columns.
- Parses optional running balance, reference and description.
- Refuses unreadable transaction rows unless `skipUnreadableRows=true`; then returns unreadable row details/count.
- Sorts newest-first statements into chronological order.
- Skips blank/summary rows and zero-amount rows.

Each line gets a SHA-256 dedupe key from date, signed amount, normalized reference/description and occurrence index among identical lines. A statement fingerprint is computed from sorted line keys. Re-importing the same file is rejected; overlapping uploads skip existing line keys. Unique database indexes enforce file hash and per-account line dedupe key.

Statement stores opening/closing balances when parsed or supplied. The line table stores optional running balance per transaction.

## Matching model

Bank and book sides use the same signed convention:
- Bank: money in positive, money out negative.
- Book: debit minus credit on the bank account's journal line.

Automatic suggestions require exact signed amount and date within configured `finance.reconciliation_tolerance_days` (default 3). Shared reference and similar description words increase score. Candidate ties are marked ambiguous and are not automatically applied. The algorithm greedily chooses strongest one-to-one pairs in deterministic order.

Manual match groups can pair one or more bank lines with one or more book lines, provided both sides are non-empty and signed totals are exactly equal. A bank line can belong to one group; a journal line can belong to one group. The repository claims all lines atomically; if any line was already taken, the whole group transaction is rolled back.

Reversal journals are paired with their original journal lines by original journal ID and line number. If both are unmatched, both sides are dropped from the unmatched book list because they net to zero. If the original is already matched, the reversal remains visible and must be reconciled separately.

## Recording missing book entries and clearing

**Create entry from bank line**
- Requires an unmatched bank line and an active reconcilable bank account.
- Counter account must be active, not the bank account, not a money account, and not a locked control account (except BANK_CHARGES).
- Money-in bank line: Dr bank, Cr counter account.
- Money-out bank line: Cr bank, Dr counter account.
- Journal source is the bank-line ID and purpose `BANK_LINE`, so the same line cannot create a second journal.
- Journal and match group are created in one tenant transaction.
- If a bank line date is in the future, the use case currently clamps the journal entry date to today's finance date.

**Clear book lines**
- Marks unmatched journal lines as CLEARED with a written reason.
- Used for legitimate old/opening entries that have no bank line.
- The reason and selected journal details are audited.
- Clearing does not create or alter a journal.

Removing a match group frees both bank and book lines. A CREATED group also unlinks the created journal line from the bank line; it does not reverse the journal itself.

## Reconciliation calculation and sign-off

For an account and period end date:

- Book balance = ledger debit minus credit through period end.
- Outstanding book items = unmatched book lines through period end, after dropping unmatched reversal pairs.
- Unmatched bank items = imported unmatched bank lines through period end.
- Statement balance = supplied typed balance, or the last non-null running balance on an imported bank line through period end.

Adjusted balances:
- Adjusted bank = statement balance + outstanding book net.
- Adjusted book = book balance + unmatched bank net.
- Difference = adjusted bank − adjusted book.

A period can complete only when:
- The month has ended in the finance timezone.
- A statement balance is known.
- Every imported bank line through period end is matched or recorded (no unmatched bank lines).
- Adjusted balances agree exactly to the kobo.
- No prior reconciliation exists for that account/period.

Outstanding book items may remain; they represent checks/deposits in transit and are included in adjusted bank balance.

Completing creates one `BankReconciliation` per account/period. A unique index prevents duplicate sign-off. The latest completed period end is used as `lockedThrough`; all statement import, match/unmatch, create-entry, clear and delete operations are intended to refuse dates up to that point.

Reopen requires a reason and is allowed only for the latest completed reconciliation for that account. Reopening deletes the sign-off row and records the previous values/reason in audit; it unlocks dates after the previous latest reconciliation.

## Persistence and migrations

Models/tables:
- `BankStatement`
- `BankStatementLine`
- `BankMatchGroup`
- `BankMatchedJournalLine`
- `BankReconciliation`

Migration `20261027090000_bank_reconciliation` creates these tables, signed kobo columns, date/line-count/non-zero checks, account/period FKs and unique indexes for statement file hash, per-account dedupe key, one match per journal line and one reconciliation per account/period.

Bank lines cascade with statement deletion. Match groups set bank-line matchGroupId null on delete and cascade journal-line mapping rows. Journal lines themselves are immutable ledger records and are never deleted by reconciliation.

## Tests and verification status

Test source inspected:
- `apps/api/tests/finance/bank-reconciliation.test.ts`
- `apps/api/tests/finance/support/reconciliation-world.ts`

Coverage includes CSV import/overlap, malformed rows, account eligibility, automatic matching/ambiguity, manual one-to-many matching, creating bank-charge journals, sign-off arithmetic, typed balance when line balances are absent, locked-month behavior and reopen. Tests use an in-memory reconciliation world and the real PostingService. No HTTP route tests or populated PostgreSQL migration/concurrency tests were found in the inspected suite.

**Verification added by R3.2 Part 2 (Issue #151)** is in the next-but-one section: real PostgreSQL + Express tests (`bank-reconciliation-http.db.test.ts`, `-concurrency.db.test.ts`, `-migration.db.test.ts`) and pure regressions (`bank-reconciliation-regressions.test.ts`). The in-memory suite above remains as fast logic coverage and is **not** counted as database proof.

## Open implementation and verification items

All eight items raised in the original review are closed by R3.2 Part 2 (see the disposition table below), except the limitations listed there under "Remaining limitations". Run the three `.db.test.ts` files and the migration check against a disposable tenant schema before production rollout.

## Source paths reviewed

- `apps/api/src/modules/bank-reconciliation/routes/bank-reconciliation.routes.ts`
- `apps/api/src/modules/bank-reconciliation/controllers/bank-reconciliation.controller.ts`
- `apps/api/src/modules/bank-reconciliation/dtos/bank-reconciliation.dto.ts`
- `apps/api/src/modules/bank-reconciliation/domain/bank-csv.ts`
- `apps/api/src/modules/bank-reconciliation/domain/bank-lines.ts`
- `apps/api/src/modules/bank-reconciliation/domain/matching.ts`
- `apps/api/src/modules/bank-reconciliation/domain/reconciliation-math.ts`
- `apps/api/src/modules/bank-reconciliation/bank-reconciliation.permissions.ts`
- `apps/api/src/modules/bank-reconciliation/bank-reconciliation.container.ts`
- `apps/api/src/modules/bank-reconciliation/usecases/`
- `apps/api/src/modules/bank-reconciliation/repositories/bank-reconciliation.repositories.impl.ts`
- `apps/api/src/modules/ledger/services/posting.service.ts`
- `apps/api/src/modules/finance-settings/domain/finance-settings.ts`
- `apps/api/src/routes/index.ts`
- `apps/api/prisma/tenant-migrations/20261027090000_bank_reconciliation/migration.sql`
- `apps/api/tests/finance/bank-reconciliation.test.ts`

## Statement authority and locking (REM-052/053)

- A statement with a running balance is authoritative: sign-off and the summary use the imported balance at month end, and a different typed value is refused (`STATEMENT_BALANCE_CONFLICT`). A typed balance is accepted only for statements without a running balance and is audited as `balanceSource: typed`.
- All changes to a bank account's statements and matches take `FOR SHARE` (deleting a statement takes the exclusive lock, see below) on its `LedgerAccount` row and re-check the lock date inside the transaction. Sign-off and reopen take `FOR NO KEY UPDATE` and do everything in one transaction, so a sign-off never commits over state it did not read.
- Limits: book postings into a signed-off month are guarded by the period/posting rules, not by this module.

## R3.2 Part 2 verification and fixes (Issue #151, REM-052 to 058)

Base: `refactor/modules` at `23dd76c741f8146cdd5eeecba12ceaa5e0bb7301`. Every item was checked against that source and against real PostgreSQL before any change.

| REM | Disposition on the base | What was done |
|---|---|---|
| 052 | Already fixed on the base (imported running balance authoritative, a different typed value refused `409 STATEMENT_BALANCE_CONFLICT`, source audited) but proven only in memory | Proven over HTTP on PostgreSQL (summary, sign-off, audit `balanceSource`); no code change |
| 053 | Lock design present and **correct** (shared `FOR SHARE` for mutations, exclusive `FOR NO KEY UPDATE` for sign-off/reopen, re-check under the lock) but proven only with an in-memory lock fake and a source-string assertion | Proven on PostgreSQL with independent connections: sign-off against import, match, unmatch, clear (both orders), entry and delete (mutation first), duplicate sign-offs, reopen against a change. Three adjacent defects found by those tests and fixed (below) |
| 054 | Confirmed: the stored statement closing balance was never used | Fixed: deterministic header rule (below) |
| 055 | Confirmed: an unreadable date plus a summary keyword anywhere in the row discarded a real transaction | Fixed: only whole-cell summary labels are skipped, anything else is reported |
| 056 | Confirmed: per-file occurrence numbering could silently collapse a genuine transaction across files | Fixed: identical rows are compared by count, a disagreement is refused until confirmed |
| 057 | Confirmed: greedy matching could take the only candidate of another line | Fixed: exact global assignment per group, conflicts flagged for review, never auto-applied |
| 058 | Confirmed: no HTTP and no real-PostgreSQL tests | Added (counts in the PR) |

**REM-054 rule (statement header closing balance).** When no running balance exists up to the month end, the closing balance stored with a statement is the evidence, provided that statement is the latest word on the account up to that day: its end date is on or before the month end **and** equals the latest bank line dated on or before the month end (so no later statement has lines in between). The **latest applicable statement is selected first** (ties on the same end date go to the most recently imported one) and only then is its closing balance looked at: if that statement has none, there is no header evidence and the typed balance is required. An older statement's header is never used in its place, including when the newer statement ends on the very same day. A statement's end date is the latest date in its uploaded file, **including rows that were already stored** (its line count is only what was new), so an overlapping re-export that stops later than an older header supersedes it. A statement that ends after the month end is not used. The source is reported as `statement_closing` and audited; a different typed value is refused like for a running balance.

**REM-055.** A row whose date cannot be read is skipped as a summary row only when a whole cell is a summary label (opening/closing/available balance, balance b/f or c/f or brought/carried forward, totals, sub-total, summary). Everything else is a problem: the file is refused (`422 STATEMENT_ROWS_UNREADABLE`, row numbers listed) unless `skipUnreadableRows` is sent.

**REM-056.** Duplicate handling is count-based, end to end. Identical rows (date, amount, reference, description) are fungible, so only two numbers matter: how many identical rows are stored and how many the file holds. The occurrence number in `dedupeKey` is kept (existing stored keys stay valid) but is only a way to give each stored copy a distinct key; **which numbers are stored is irrelevant**, because deleting a statement can leave gaps (only `X#2`, or only `X#65`, may remain). The stored count is read exactly from the stored rows' own fields on the file's dates, grouped by the same identity the keys are built from, so it needs no hash probing and has no search window. Per group: none stored means every row is new; **equal counts mean the whole group is a repeat, whichever numbers remain**; any other combination is ambiguous and is refused with `409 STATEMENT_DUPLICATES_AMBIGUOUS` listing the groups and writing nothing. Sending `confirmAmbiguousDuplicates: true` trusts the stored rows and imports **exactly (rows in the file minus rows stored)** rows, under the first free occurrence numbers (a number whose key is not stored), so nothing is imported because "its own" positional key is missing and the unique index cannot be hit; a file holding fewer rows than are stored imports nothing. A bank-provided reference is part of the identity, so rows with distinct references never collide.

**REM-057.** Candidates are grouped into connected components. Each component is solved exactly (most pairs, then highest total score, ties broken by ids, so the result never depends on input order) up to 12 lines on the smaller side; a larger component is left entirely for review. A pair is `ambiguous` (suggested, never applied automatically) if it is not the best candidate of its own bank or book line, if another assignment is equally good, or if the component was too large.

**Defects found by the real-PostgreSQL tests and fixed.**
1. Deleting a statement took the shared lock, so it could run at the same moment as a match: the match claimed a line, the delete (blind to the uncommitted claim) removed it, and the match committed with no bank line (reproduced: match 201 and delete 200). Delete now takes the exclusive lock, waits for in-flight matches and then re-counts matched lines.
2. Two identical uploads at once made the loser answer `500`: the inserts use raw SQL, whose unique violation reaches the code as `P2010` with the code in `meta.driverAdapterError.cause`, and `isUniqueViolation` only knew `P2002` (the in-memory fake emulated `P2002`, which is why this was invisible). It now recognises both and answers `409 STATEMENT_ALREADY_IMPORTED`.
3. A second simultaneous reopen answered success and wrote a second "reopened" audit entry. It now answers `404` after finding the sign-off already gone.

**Concurrency matrix proven on PostgreSQL** (a side connection holds a table lock so one request stops at its write; the other is then observed waiting on the account row lock in `pg_stat_activity`; no sleeps):

| First request (stopped at its write) | Second request | Outcome |
|---|---|---|
| sign-off | import, match, unmatch, clear | waits, then `409 RECONCILIATION_LOCKED`, nothing changed |
| import, match, unmatch, clear | sign-off | waits, then decides on the committed state: `UNMATCHED_BANK_LINES` or `RECONCILIATION_DIFFERENCE` |
| entry, delete statement | sign-off | waits, then succeeds on the final data |
| sign-off | sign-off | one `201`, one `ALREADY_RECONCILED`, one row |
| reopen | reopen | one `200`, one `404`, one audit entry |
| reopen (uncommitted) | change to the signed-off month | refused as locked while the reopen is uncommitted, succeeds after it commits |
| match / match, same bank line or same journal line | | one `201`, one `409`; the loser's already-claimed lines are rolled back |
| import / import, same file | | one `201`, one `409 STATEMENT_ALREADY_IMPORTED`, one statement |
| entry / entry, same bank line | | one `201`, one `409`, one journal |
| match / delete statement | | never a match group without its bank line |

Entry and delete against a sign-off already in progress cannot be tested in that order: after a sign-off there are by definition no unmatched bank lines left in the locked months to turn into entries, and a delete there is refused as `STATEMENT_HAS_MATCHES`.

**Routes.** `bank-reconciliation-http.db.test.ts` runs the real Express app: authentication, tenant resolution (a token of one school on another school's host is `403 TENANT_MISMATCH`), the `finance.bank_reconciliation` plan feature (`403` for everyone while off, including the admin), each of the five permissions against every route, strict validation (`400`), stable error codes, and the full import, match, entry, clear, summary, sign-off, locked, reopen flow. `requirePermission` is "holds this permission at any scope"; the catalog gives these five to STAFF at ALL scope only, so no OWN grant can be created through role editing.

### Migration safety (`20261027090000_bank_reconciliation`)

Verified by `bank-reconciliation-migration.db.test.ts` on PostgreSQL:
- **Empty tenant schema:** adds exactly one enum (`BankMatchKind`), five tables, 10 indexes and 8 foreign keys, and changes nothing that existed (catalog snapshots compared).
- **Populated tenant schema** (real journals, a statement and a match): the rollback below leaves every ledger account, journal and line untouched (counts, totals and an id checksum compared); the migration then re-applies; the foreign key to `JournalLine` is enforced; the module works end to end on the existing journals.
- **Atomic:** a failure part-way (the last table pre-existing) leaves none of its earlier objects behind. Running it twice fails with "already exists" and changes nothing.

**Rollback** (only for an unreleased deployment: it discards all statements, lines, matches, clears and sign-offs; ledger data is untouched):

```sql
DROP TABLE "BankMatchedJournalLine";
DROP TABLE "BankReconciliation";
DROP TABLE "BankStatementLine";
DROP TABLE "BankMatchGroup";
DROP TABLE "BankStatement";
DROP TYPE "BankMatchKind";
```

Recovery after a rollback: re-run the migration, then re-import the statements and match again (no reconciliation data is recoverable from the ledger). Removing or marking the migration in the tenant migration history is done by the tenant migration tooling and is **not** exercised by this test, which covers the SQL only. There is no data migration and no backfill; the fixes above add no schema change.

### Remaining limitations
- A single identical row present in two files is treated as the same transaction (the ordinary overlap; this also holds after statements were deleted, because only the counts are compared). Two real, identical, same-day transactions that each appear in only one of two statements are indistinguishable without a bank identifier or running balance; the importer cannot detect that case.
- Matching is not time-boxed for components above 12 lines on the smaller side: they are always flagged for review.
- The header closing-balance rule trusts the last date in a statement's file as its coverage; a statement that ends before the month end with no later lines anywhere is treated as covering it. An upload whose rows are all already stored is refused as already imported, so its own closing balance is not recorded.
- No live bank or provider was used; everything is the real application against a real PostgreSQL schema.
- Book postings into a signed-off month remain governed by the period rules, outside this module.
