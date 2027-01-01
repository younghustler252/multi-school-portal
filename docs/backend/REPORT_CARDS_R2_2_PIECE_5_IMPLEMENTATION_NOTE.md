# Report cards R2.2 Piece 5: source-writer locking, HTTP and migration verification, final review

Branch `feature/report-cards-r2.2`. Scope: `REPORT_CARDS_R2_2_PIECE_5_IMPLEMENTATION_TASK.md`. No PR, no merge, no rebase, no live tenant migration. All database work ran on disposable schemas in a local test database.

## 1. REM-010: source locking

### Protocol (as approved)

One transaction-scoped PostgreSQL advisory lock per class and term:

`hashtextextended('report-sources:' || classId || ':' || termId, 0)`

| Who | Lock | When |
|---|---|---|
| Anything that changes what a release reads (writers below) | `pg_advisory_xact_lock_shared` | first statement of the writer's transaction |
| Release (`ReportCardReleaseService.release`) | `pg_advisory_xact_lock` (exclusive) | first step of its transaction: one read of the cards' class and term (key columns only), then all exclusive locks in canonical order, before any card or source read |

Rules kept: `$executeRaw` only (the functions return void), never session-level. Several keys are taken in one canonical order, **classId then termId, compared by code unit**: the full key set is resolved and de-duplicated first, then each lock is its own awaited statement over the sorted list (corrected in review P5-01, section 7; the first version used an `ORDER BY` inside a derived table, which does not guarantee the order volatile lock calls run in). A transaction takes every key it needs in its first lock call; later calls may only repeat keys already held. The key text exists in one file, `src/infrastructure/database/report-source-lock.ts`, which also exports `holdsReportSourceLock` (checks `pg_locks` for this backend). Release verifies it holds every lock after reading card state (`REPORT_CARD_SOURCE_LOCK_MISSING`, 409), and `ReportCardLifecycleService.releaseDrafts` refuses to run unless the exclusive lock is held, so a future caller cannot release unlocked.

### Fingerprint

Sorted text lines, three kinds: `<classSubjectId>@<publishedAt|none>` per visible mark sheet, `subject:<classSubjectId>:<staffId|->` per class subject, `student:<studentId>` per student on the class list. Staleness reasons: mark sheet reopened, more subjects published, mark sheet published again, class list changed, subjects of the class changed. A card made before this piece has a sheets-only ("legacy") fingerprint. It is compared on sheets only and cannot be released until generated again.

### Writer inventory and lock coverage (18 entries, from `tests/report-cards/source-writers.inventory.ts`)

| Writer | What it changes | Lock |
|---|---|---|
| `sheet-transition.usecase` (`transition`) | publish, lock, reopen, submit, approve a mark sheet | shared, class list and bands read after the lock |
| `grades-sheets.repository.createSheet` | first creation of sheets for a class subject | shared, `createMany skipDuplicates` then re-read |
| `class.repository.impl`: `assignSubject`, `updateClassSubject`, `removeSubject`, `clearManualOverride`, `createClassSubjects`, `seedTermAssignments` | class subjects | shared (by class subject ids, or by term) |
| `enrolment.repository.impl`: `lockAndCount`, `create`, `createMany`, `update`, `completeActive` | class list | shared (row locked first; current and destination class as one sorted set when it moves) |
| `student.repository.impl`: `lockAndCount`, `enrol`, `moveEnrolment`, reopen path | class list | shared (from and to class as one sorted set when it moves) |
| `session.repository.impl.makeTermCurrent` | term roll-over | shared, term wide |

Exempt, with reason recorded in the inventory: `term-rollover.ts` (runs only inside `makeTermCurrent`), `save-scores.usecase.ts` (draft sheets only; a draft is invisible to report cards), the lock file itself. Not source writers: `deleteClassIfUnused` (deletes only a class with no use), student name edits (see section 6).

Adding a writer: call a `lockReportSourcesShared*` helper first in its transaction, add one entry to `WRITERS`, add a two-connection race when it changes what a release reads. The architecture test fails if a file writes a source table and is in neither list.

### Concurrency topology and observed outcomes

Two real connections (`source-lock.concurrency.db.test.ts`, 21 tests, real services over a real tenant schema). Writer-first: a trigger-based advisory gate holds the writer inside its transaction while `pg_locks` is observed; release must wait, then sees the new state and refuses as stale. Release-first: release is paused inside `currentFingerprint` while the writer starts; the writer must wait until release commits, then succeeds.

| Scenario | Outcome |
|---|---|
| sheet reopen / publish again / lock, first sheet creation | release waits or refuses as stale; never releases a card built on the old sheets |
| class subject insert / delete | same, reason "subjects of this class changed" |
| enrolment create / withdraw / move between classes | same, reason "class list changed" |
| shared writers against each other | do not block each other |
| writer rollback | leaves no lock behind |
| stale release | exclusive lock freed at its end |

Mutation check: with the exclusive release lock disabled, 18 of the 21 fail and 3 pass (the 3 are the protocol tests that do not depend on release exclusivity). The lock file was restored afterwards.

## 2. REM-013: HTTP and migration tests

### HTTP (`report-cards.http.db.test.ts`, 22 tests)

The real `report-card.routes` router and the real `optionalAuthenticate`, `resolveTenant`, `validateTenantOwnership`, RBAC and error handler, in the order of `app.ts`, on a real socket, over a populated tenant schema (admin, override publisher, viewer, two branch staff, a person with no report card permission, three guardians, a student; cards: A amended, B released, C withdrawn). Real signed tokens.

Covered: no token and bad token (401), unknown host (404), platform host (400), token of another school (403); validation errors before any work; staff permission and scope (a person without report card permission 403; publish and generate need their own permission; BRANCH scope: other branch 404 on the card and refused on the overview; ASSIGNED scope is not exercised over HTTP); family ownership (another family's child is 404 on card, history, preview); list holds only the family's own released card; student sees only their own; amendment in preparation invisible (family still reads revision 1, history lists only released versions); withdrawn card gone for the family; family projection carries no workflow or internal field; family cannot publish, withdraw, generate, or see the overview; all-required release enforced on the route (`blocked`, nothing moves); override needs `report_cards.publish_incomplete` (403 otherwise); a class is released as a whole; after release the pointer moves to revision 2 and revision 1 stays in history as superseded.

Observed behaviour recorded, not changed: family history of a withdrawn card is 404 (withdrawn revisions are not part of family history); `/pdf` is plan gated (`report_cards.pdf`) before ownership is reached (PDF archive is R2.4).

### Migration (`migration.db.test.ts`, 10 tests)

Setup: a disposable schema built from every tenant migration before `20261211090000_report_card_revisions`, cards seeded as the old application left them (published, draft, draft with an unpublish reason), then the expand migration, the `20261213090000` follow-up, and the backfill.

Asserted: no existing card column value changes; tables, columns, settings default and check constraint; the partial unique indexes (one released and one open per card, open set includes `returned` after the follow-up) and the named foreign keys; all guard, pointer, append-only and reference triggers exist; backfill then reconcile is clean; the database refuses edits to released content, deletes, `released -> draft`, a draft jumping to released, action edits and deletes, truncates, and a pointer into another card's history.

Re-run behaviour, as designed: the backfill is idempotent (also `backfill.db.test.ts`, about 20 tests); the follow-up migration is re-runnable; the expand migration is a one-shot (plain `CREATE`), and a second run fails as a whole and changes nothing. It is not idempotent by design; the migration runner records it as applied.

## 3. REM-014: typing

`repositories/card-table.ts` no longer hand-writes the Prisma delegate. `CardRow`, `CardWithRefs` and `CardTable` come from the generated client (`Prisma.ReportCardGetPayload`, `Prisma.ReportCardDelegate`), `CARD_INCLUDE` is `as const satisfies Prisma.ReportCardInclude`, and a compile-time guard keeps the revision pointer columns on `CardRow`. Only `import type` is used from the generated client. Test helpers' fake table is cast once with `as unknown as CardTable`.

## 4. Verification (every result below is LOCAL; no CI run exists for these commits yet)

Environment: PostgreSQL 16 and Redis 7 on localhost, `NODE_ENV=test`, test database `schoolos_test`, public schema migrated.

| Check | Command (from `apps/api`) | Result |
|---|---|---|
| Lock concurrency | `npx tsx --import ./tests/setup/env.ts --test tests/report-cards/source-lock.concurrency.db.test.ts` | 21 / 21 pass |
| Lock architecture | same, `source-lock.architecture.test.ts` | 27 / 27 pass |
| HTTP | same, `report-cards.http.db.test.ts` | 22 / 22 pass |
| Migration | same, `migration.db.test.ts` | 10 / 10 pass |
| Whole report-card directory | same, `tests/report-cards/*.test.ts` | 212 tests, 212 pass, 0 fail (baseline before this piece: 132). After the P5-01 correction: see section 7 |
| Full API suite | `npm test` with `TZ=UTC PGTZ=UTC` | 2415 tests, 523 suites, 2415 pass, 0 fail, 0 skipped (before P5-01; after: section 7) |
| Typecheck | `npx tsc --noEmit -p .` | exit 0 |
| Production build | `npx tsc -p . --outDir <temp>` | exit 0. `npm run build` was not run as written: its `prebuild` is `prisma generate`, which needs the blocked engine download (below). The generated client is committed, and CI checks it is current |
| Connection budget | `npm run check:db-budget` | satisfied (committed 448, headroom 24) |
| Prisma validate | `npx prisma validate` | **BLOCKED**, see below |
| Prisma migration status / drift | `npx prisma migrate status` | **BLOCKED**, see below |

Full suite without `TZ=UTC` (machine and database timezone Africa/Lagos): 2414 pass, 1 fail, `tests/attendance/migration.db.test.ts` ("old dates are not rewritten", one hour offset). It fails the same way with all my changes stashed, passes under `TZ=UTC`, and CI runs in UTC. It is local environment, not this branch.

### Blocked checks, not passing

`prisma validate` and `prisma migrate status` stop before reading the schema: the schema engine download (`binaries.prisma.sh`) is refused by the sandbox proxy with HTTP 403. This is **not** a passing Prisma validation and must not be reported as one. What stands in for it: the tenant migrations were applied by hand to disposable schemas by the DB tests, `tsc` passes against the committed generated client, and CI runs `prisma generate` followed by `git diff --exit-code apps/api/src/generated`. Drift between `tenant.prisma` and the migration SQL stays **unverified until CI or a machine with engine access runs it**.

Other limitations of this environment: Redis was not running at first (a local instance was started for the HTTP test); the HTTP test mounts the app's middleware order on a small Express app, not `app.ts` itself.

## 5. Consolidated review of R2.2 (base `8aa9d7e`, parent of piece 1, to this piece)

Source change outside tests and generated code in this range: schema `tenant.prisma`, two migrations, the report-cards module, and the grades sheet transition (plus this piece's writers). Checked against the piece 1 to 4 checklist:

| Item | Finding | Disposition |
|---|---|---|
| Migrations | two report-card migrations in the R2.2 range, unique timestamps, no duplicate or edited earlier migration | ok |
| Schema and database integrity | triggers and constraints exercised against a populated schema (section 2) | ok |
| Backfill safety | idempotent, never touches a card with revisions, nulls for unknown dates and actors, B4 precedence, reconcile | ok (`backfill.db.test.ts`) |
| Lifecycle (release, amend, withdraw, positions) | released pointer moves with release, withdraw reopens a draft, amend leaves revision 1 current | ok; now also proven over HTTP |
| Release paths and all-required | the only releasing code path is `ReportCardReleaseService.release` calling `releaseDrafts`; `allowMissing` needs `report_cards.publish_incomplete`; both refuse without the exclusive lock | ok |
| Family reads, history, isolation | hand-written projections; another family's child is 404; drafts and amendments in progress invisible; withdrawn revisions not shown | ok |
| Staff routes broadened | the only route change in R2.2 is the additive `GET /:id/history` | ok |
| Stable slot and pointers | database refuses cross-card and non-released pointers | ok |
| Temporary direct release | still the interim decision: draft goes straight to released through the existing publish route; submit, approve flow is R2.3 | open by design, owner R2.3 |
| **F-1** Guardian notification after release never works under the real container | `NotificationDispatchService` reads an optional dependency `transaction` through Awilix's proxy, but the container registers it as `tenantTransaction`, so the lookup throws "Could not resolve 'transaction'". Release still succeeds; the notifier catches it and returns `notifyError`. Seen in the HTTP test log. File is outside the R2.2 diff | **not fixed here** (out of scope). Owner: notifications module. Needs its own fix and test |
| F-2 Student name and identity edits are not in the fingerprint | a renamed student does not make a card stale | known limitation, documented; decide in R2.3 whether the snapshot should track it |
| F-3 Cards made before this piece | have a sheets-only fingerprint and cannot be released until generated again | intended; needs a line in the rollout checklist |
| F-4 `/pdf` plan gate runs before the ownership check | a family of another child gets 403 not 404 on that one route | harmless (no data), R2.4 owns the PDF route |
| F-5 `deleteClassIfUnused` and draft score saves take no lock | neither changes what a release reads | documented |

No new blocking defect was found in the R2.2 code. F-1 is a defect in code this branch does not own.

## 6. Outstanding gates and deferrals

- **R0.2 fail-closed tenant migration rollout gate: NOT proven here.** It is an external release prerequisite. Nothing in this piece, including the migration tests, demonstrates it. No live tenant was migrated.
- Prisma validate and migration status/drift: blocked (403), to be run in CI or elsewhere.
- CI has not run for these commits. After the push, the run URL has to be taken from GitHub Actions.
- F-1 (notifications) to its owner.
- Deferred, untouched: R2.3 Report Desk, R2.4 Template Studio and PDF archive, R0.6 and R0.7 workers, REM-009 and REM-011, Finance, Analytics, Auth, general frontend and API reconciliation.

## 7. Review finding P5-01: deterministic multi-class lock ordering (correction to commit 09e202f)

Source: `REPORT_CARDS_R2_2_PIECE_5_REVIEW_FOLLOWUP.md`. Finding accepted as written: a release that needs exclusive locks on classes A and B could deadlock with a move B to A, because the move took its two class locks in separate calls (current class first), and because the key rows were sorted only inside a derived table of a SELECT that calls a volatile lock function.

### Changes

| Where | Change |
|---|---|
| `report-source-lock.ts` | one `acquire(db, mode, keys)`: de-duplicate, sort by `compareReportSourceKeys` (classId, then termId, code-unit compare), then one awaited `$executeRaw` per key. `lockStatement` and its derived-table `ORDER BY` are gone. Key text still built only here. Keys that come from rows (class subjects, cards, enrolments, a whole term) are read first, then locked through `acquire`. New exports: `canonicalReportSourceKeys`, `compareReportSourceKeys`, `lockReportSourcesExclusive`, `lockReportSourcesSharedForSources` (merges explicit keys with the classes of students being closed) |
| `lockReportSourcesSharedForEnrolment(db, id, alsoClassIds)` | row is locked `FOR UPDATE` first, then the current and destination classes are locked as one sorted set |
| `EnrolmentRepositoryImpl.update`, `StudentRepositoryImpl.moveEnrolment` | one call with the destination, no separate second lock call |
| Same split pattern, found by reviewing every caller | a transaction that took one class lock in `lockAndCount` and another class in a later call could still invert the order. New `tx.lockSources(...)` takes all classes first, and is called first in: `update-enrolment.usecase` (current and target), `transfer-student.usecase` (from and to), `promotion.usecases` (new-term classes and the classes being closed, in different terms). Student import already locked its classes sorted, in one term, and still does |
| Release | unchanged in meaning: the exclusive locks are all held, in canonical order, before any card or source read. The one read before them is the cards' class and term (key columns), which is how the keys are known. `holdsReleaseLock` still checks every class the cards turn out to be in |

Cost: a whole-term lock (term roll-over) is now one statement per class instead of one for all. It runs once per roll-over.

### Regression tests (`source-lock.ordering.db.test.ts`, 12 tests; independent connections, `pg_locks` as the barrier, no sleep as synchronisation, 20 s guard only)

| Test | What it proves |
|---|---|
| canonical order (no database) | sorted, de-duplicated, code-unit order |
| 4 tests: both production move paths x both directions, against a connection holding the lower exclusive lock | the move waits on the lowest key and **holds no source lock while waiting**; the releaser's next step (higher key) is granted at once; after commit the move completes and the student is in the destination class. This is the old cycle, reproduced deterministically |
| two shared multi-key acquisitions in opposite input order | both wait on the same lowest key, neither holds anything, both complete |
| two exclusive multi-key acquisitions in opposite input order | the second never holds the higher key while waiting |
| move while a release already holds both locks | the move waits, then proceeds after the release commits |
| 4 tests: the PRODUCTION release over two classes racing a production move (both paths, both directions) | no deadlock (40P01), both finish, and the result is serialized: all six cards released, or all six refused as stale |

The existing single-class writer-first and release-first cases are unchanged and still pass. Mutation check: with the sort removed from `canonicalReportSourceKeys`, 6 of the 12 new tests fail. The lock file was restored. The architecture suite gained three checks (sequential awaited acquisition and no unordered SELECT; the move passes its destination to the enrolment lock call and has no second call; `lockSources` comes first in the three multi-class use cases).

### Local verification after the correction (all LOCAL; CI: `gh run list` for the branch returned no run, so there is no CI result for either commit)

| Check | Result |
|---|---|
| concurrency + ordering + architecture files | 63 tests, 63 pass, 0 fail |
| `tests/report-cards/*.test.ts` | 227 tests, 227 pass, 0 fail, 0 skipped |
| full API suite, `npm test`, `TZ=UTC PGTZ=UTC` | 2430 tests, 525 suites, 2430 pass, 0 fail, 0 skipped |
| `npx tsc --noEmit -p .` | exit 0 |
| production build, `npx tsc -p . --outDir <temp>` | exit 0 (`npm run build` not run as written: `prebuild` is `prisma generate`) |
| `npm run check:db-budget` | satisfied (committed 448, headroom 24) |
| `npx prisma validate`, `npx prisma migrate status` | **still BLOCKED**: schema engine download refused with HTTP 403. Not a pass. Drift unverified |

Unchanged: the R0.2 fail-closed tenant migration gate is not proven. No live tenant migration was run. No PR, merge or rebase.

## 8. Review finding P5-02: one acquisition order across row locks and advisory locks (correction after 88fe2b7)

Source: `REPORT_CARDS_R2_2_PIECE_5_REVIEW_FOLLOWUP_P5_02.md`. Accepted as written. After P5-01 the update path was advisory keys then enrolment row (`UpdateEnrolmentUseCase`: `lockSources`, then `lockAndCount`, then `update` locked the row), while `moveEnrolment` was row then advisory keys. Sorting advisory keys among themselves cannot remove a cycle that passes through a row lock and a release's exclusive key.

### The cycle (as posted)

release holds the lower key exclusively and waits for the higher; writer 1 (key first) holds a shared lock on the higher key and waits for the enrolment row; writer 2 (row first) holds that row and waits for the lower key. The old code could be in exactly this state. The stale pre-read in `UpdateEnrolmentUseCase` (read before the transaction) made it easy to reach.

### The one global order

Every transaction that changes enrolments acquires, never backwards:

1. the enrolment **rows** it will change: `SELECT ... ORDER BY "id" FOR UPDATE` (a sorted scan is locked in output order), one statement, all rows;
2. the **complete shared source key set**: the rows' own class and term, every destination, any other keys (promotion's new-term classes), in the P5-01 canonical order, one lock per statement;
3. class rows (`lockClass`), seat counts, and every other read or write.

A writer therefore never waits for an enrolment row while holding a source lock. The release takes only advisory locks (no enrolment row locks), first. So no wait cycle can contain both lock classes.

### Changes

| Where | Change |
|---|---|
| `report-source-lock.ts` | new `lockEnrolmentRowsThenSharedSources` (the only place the enrolment `FOR UPDATE` exists); `lockReportSourcesSharedForEnrolment`, `...ForEnrolments`, `...ForSources` are thin wrappers over it, so even direct callers (`undoGraduation`) are row first |
| `report-source-lock.ts` | new `EnrolmentLockOrder`, one per transaction. It refuses an enrolment row that was not already locked once any source lock is held, and refuses a destination class that was not named in the first `lockEnrolment` call (both are `Error`s naming P5-02: programming mistakes, never retried, never a caught `40P01`). Rows locked once are cached and reused |
| `EnrolmentRepositoryImpl.transaction`, `StudentRepositoryImpl.transaction` | every lock goes through that object. New transaction call `lockEnrolment(id, destinationClassId?)` returns the locked row as it is now. `update()` and `moveEnrolment()` reuse the cached row; with no earlier lock they lock the row first |
| `completeActive` | `order.completing`: reuses the rows locked by `lockSources` (promotion); if it is the first call it locks rows then keys. A row that became active after the first call and was not locked is refused with the P5-02 `Error` instead of being locked out of order (an extreme edge: it needs a concurrent reopen of a completed enrolment) |
| `UpdateEnrolmentUseCase` | first in its transaction: `lockEnrolment(id, destination)`. The row as it is NOW is compared with what was read before the transaction; a different class, term or status is refused as the new 409 `ENROLMENT_CHANGED` (`enrolmentErrors.changedMeanwhile`) instead of acting on stale data. Seat count only after that. Business rules for capacity are unchanged |
| `TransferStudentUseCase` | first in its transaction: `lockEnrolment(enrolmentId, toClassId)`, then the existing `transferConflict` if the row is not the active enrolment in the planned class and term, before `moveBranch` and the seat count |
| `PromoteStudentsUseCase` | unchanged call (`lockSources` first), now row first: the active enrolments of the students being closed are locked sorted by id, then new-term classes plus those rows' classes |

Behaviour change to flag: a move that used to apply on top of a pre-read that was already stale now returns 409 `ENROLMENT_CHANGED`. Without a race nothing changes.

### Regression tests

`source-lock.row-order.db.test.ts`, 8 tests, independent connections, `pg_locks` and `pg_stat_activity` as barriers, no sleep as synchronization (20 s guard only), `40P01` is a failure.

| Test | Kind | Proves |
|---|---|---|
| three-transaction cycle | production | the real release holds the lower key and waits for the higher (a plain holder keeps the higher key); a real row-first writer holds the row and waits for the lower key; a real `UpdateEnrolmentUseCase` with a stale pre-read waits for the row **holding no source lock**. All finish in order (release, writer 2 applies, writer 1 refused `ENROLMENT_CHANGED`), no 40P01 |
| pre-read stale before the transaction | production | row moved after the use case read it, before its transaction: refused after the row lock |
| `UpdateEnrolmentUseCase` and `StudentRepositoryImpl.moveEnrolment` on the same enrolment during a multi-class release, both start orders (2 tests) | production | neither holds a source lock while waiting; exactly one move wins; the loser is `ENROLMENT_CHANGED` or `false`; release finishes |
| real `PromoteStudentsUseCase` racing a move on a row of the same term, both start orders (2 tests) | production | completes both ways, no partial source lock while waiting, the old-term enrolment ends `completed` |
| lock-order object refuses row-after-source, update after a source lock, an unnamed destination | protocol | the forbidden orders cannot be written by accident |
| forbidden order really deadlocks | hazard (hand-driven, not a production path) | a writer that holds the higher key first, plus the row-first writer and the release, gives PostgreSQL `40P01`: the reason for the rule |

Invariant sampled in every production scenario: backends waiting for a row while holding any source advisory lock = 0.

Mutation check: with `assertNoSourceHeld` disabled and the update use case taking its keys before the row again, 3 tests fail (the cycle test, the update/move test and one architecture test). Files restored.

Architecture tests added to `source-lock.architecture.test.ts` (6): the row `FOR UPDATE` precedes `acquire()` in the one helper and is sorted by id; the enrolment `FOR UPDATE` exists in one file only; both transaction wrappers build one `EnrolmentLockOrder` and call no lock helper directly; the lock-order object checks before locking and names the destination rule; the use cases lock the row before `lockAndCount` or `moveBranch` and no longer take a partial key set; promotion locks first and `completeActive` has no second path. The writer inventory recognises the new `order.*` calls.

### Verification after P5-02 (all LOCAL; `gh run list` for the branch shows no CI run for any of these commits)

| Check | Result |
|---|---|
| row-order + ordering + concurrency + architecture files | 77 tests, 77 pass, 0 fail |
| `tests/report-cards/*.test.ts` | 241 tests, 241 pass, 0 fail, 0 skipped |
| full API suite `npm test`, `TZ=UTC PGTZ=UTC` | 2444 tests, 526 suites, 2444 pass, 0 fail, 0 skipped |
| `npx tsc --noEmit -p .` | exit 0 |
| production build `npx tsc -p . --outDir <temp>` | exit 0 (`npm run build` not run as written: `prebuild` is `prisma generate`) |
| `npm run check:db-budget` | satisfied (committed 448, headroom 24) |
| `npx prisma validate` | **BLOCKED**, schema engine download refused, HTTP 403. Not a pass |

Still true: the R0.2 fail-closed tenant migration gate is not proven; no live tenant migration; no PR, merge or rebase.
