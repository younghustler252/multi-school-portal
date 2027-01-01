# R2.2 Piece 5 Review Follow-up — P5-02: Consistent Enrolment-Row and Advisory-Lock Ordering

**Branch:** `feature/report-cards-r2.2`  
**Scope:** R2.2 Piece 5 only  
**Status:** Required before Piece 5 approval  
**Do not:** open a PR, merge, rebase, run live tenant migrations, or expand into R2.3/R2.4 or unrelated modules.

## 1. Review finding

The P5-01 correction fixes the original *advisory-key ordering* defect: multi-key locks are now sorted and acquired one awaited statement at a time. However, the current implementation still has two different acquisition orders for the same enrolment write paths:

- `UpdateEnrolmentUseCase` calls `tx.lockSources(...)` before `tx.lockAndCount(...)` and ultimately `tx.update(...)`. The latter obtains the enrolment row with `SELECT ... FOR UPDATE` inside `lockReportSourcesSharedForEnrolment`.
- `StudentRepositoryImpl.moveEnrolment` obtains the enrolment row with `FOR UPDATE` first, then acquires the source advisory locks.

This creates an **advisory-lock → enrolment-row** path and an **enrolment-row → advisory-lock** path. Canonical ordering among advisory keys alone does not eliminate a cycle involving a row lock and a release's exclusive advisory lock.

### Deadlock topology to cover

Use three independent PostgreSQL transactions:

1. A multi-class release holds an exclusive source lock for one class/term and waits for the next key in canonical order.
2. An enrolment writer using the pre-lock path holds a shared source lock on that next key, then waits for the enrolment row.
3. A second enrolment writer has locked that enrolment row with `FOR UPDATE`, then waits for the source key held exclusively by the release.

The resulting wait cycle can be: release → shared key held by writer 1 → enrolment row held by writer 2 → exclusive key held by release.

The stale pre-read in `UpdateEnrolmentUseCase` makes this worth testing explicitly: the class/term read before the transaction may no longer describe the row when the transaction begins.

## 2. Required correction

Audit every R2.2 source writer that can lock an enrolment row and acquire report-source advisory locks. Establish and document **one global acquisition order across both lock classes**, not merely a sorted order among advisory keys.

Preferred direction: for enrolment updates/moves, resolve and lock the relevant enrolment row(s) first in a deterministic row order, then resolve the complete current + destination class/term key set and acquire all advisory locks in canonical order, then perform capacity checks and writes. Avoid taking a partial advisory set before obtaining a row lock if a later step can still need that row.

Provide a transaction API that makes this order difficult to violate. For example, a dedicated operation can lock one enrolment row and its complete source-key set (including the destination) before the caller runs seat checks; the later update/move must reuse that locked row rather than independently acquiring locks in a different order.

For multi-enrolment operations (promotion/completion), resolve and lock the complete affected enrolment rows deterministically before acquiring the merged source-key set, or provide a rigorously justified alternative that prevents the mixed-order cycle. Do not solve this by relying on retries or by catching PostgreSQL deadlock error `40P01`.

Keep the following invariants:
- All source advisory keys are deduplicated and acquired in the existing canonical `classId`, then `termId` order.
- The complete key set is acquired before source-dependent reads/writes and before release-sensitive seat/source checks.
- Release still obtains all exclusive keys before reading report-card/source state.
- Locks remain transaction-scoped and advisory lock calls continue to use `$executeRaw`.
- Preserve existing business semantics for enrolment capacity, transfer, promotion and report-card staleness.

## 3. Required PostgreSQL regression tests

Add deterministic, real-PostgreSQL, independent-connection tests (observe `pg_locks`; do not use sleeps as synchronization) for:

1. The three-transaction cycle described above, including the stale pre-read case. Assert all transactions complete in the valid serialized order and no `40P01` occurs.
2. Concurrent `UpdateEnrolmentUseCase` and `StudentRepositoryImpl.moveEnrolment` attempts against the same enrolment while a multi-class release is acquiring the affected class keys.
3. The corresponding reverse start order.
4. A promotion/completion transaction racing an enrolment move on a row in the same term.
5. Verify no transaction waits for an enrolment row while holding a partial advisory-lock set if it will later need another source key.

Use production repository/use-case paths where practical. If a test uses a controlled lock holder, clearly separate that protocol test from the production-path regression.

## 4. Architecture protection

Extend the architecture tests/inventory so future code cannot silently introduce both acquisition orders for an enrolment source writer. Assert that the transaction API acquires the enrolment row(s) and complete advisory-key set in the prescribed order, and that update/move methods reuse the already locked row rather than taking a second, differently ordered path.

## 5. Verification and handoff

After correction:
- Run the new row/advisory ordering tests and existing P5-01 ordering tests.
- Run all source-lock concurrency and architecture tests.
- Run the full report-card test directory and full API suite.
- Run typecheck, production TypeScript build check and DB connection-budget check.
- Report exact commands and results, distinguishing local results from CI.
- Re-attempt Prisma validation/migration status only if the schema-engine environment is available; otherwise retain HTTP 403 as a blocked check, not a pass.
- Update the Piece 5 implementation note with the finding, correction, test topology and results.
- Push the correction to `feature/report-cards-r2.2` and stop for review.

No PR, merge, rebase or live tenant migration.
