# R2.2 Piece 5 — Review Follow-up: Deterministic Multi-Class Lock Ordering

**Branch:** `feature/report-cards-r2.2`  
**Reviewed implementation commit:** `09e202f3aca14dc0bb13c38d87876d7ecc89e240`  
**Scope:** Correct the source-lock ordering defect identified in the Piece 5 review. Do not expand into unrelated roadmap work.

## Finding P5-01 — Multi-class enrolment moves can acquire source locks in inconsistent order

**Status: Blocking correction**

The new source-lock protocol correctly introduces a shared lock for each affected class/term and an exclusive lock for release. However, enrolment moves currently acquire the two class locks in separate calls and therefore do not guarantee a common global order.

Affected paths:

- `apps/api/src/modules/enrolment/repositories/enrolment.repository.impl.ts`, transaction `update`:
  1. `lockReportSourcesSharedForEnrolment(raw, id)` locks the enrolment row and acquires the shared lock for its current class/term.
  2. A separate `lockReportSourcesShared(raw, [{ classId: target, termId: row.termId }])` acquires the destination class lock.
- `apps/api/src/modules/students/repositories/student.repository.impl.ts`, `moveEnrolment`: follows the same current-class-then-destination-class sequence.
- `apps/api/src/infrastructure/database/report-source-lock.ts`, `lockStatement`: the key rows are ordered inside a derived table, but the outer SELECT that invokes the advisory-lock function has no ordering guarantee. Do not rely on an inner `ORDER BY` as proof that volatile lock-function calls execute in that order.

### Why this matters

A release request can contain report cards from more than one class/term. It obtains the exclusive locks for all those class/term keys in one call.

Consider a release needing exclusive locks for classes A and B, and a student move from B to A:

1. The release obtains exclusive A and then waits for B.
2. The move obtains shared B first, then waits for shared A.
3. The release is waiting for the move's shared B lock, while the move is waiting for the release's exclusive A lock.

That is a lock-order deadlock. The reverse move or another multi-key writer can produce the same class of inversion. The existing test that verifies both class locks are held does not exercise this interaction with a multi-class release.

This violates the documented protocol requirement that all multi-key locks are acquired in one deterministic global order.

## Required correction

1. **Make multi-key acquisition globally deterministic.**
   - Resolve and de-duplicate the complete set of class/term keys first.
   - Sort by a single documented canonical order, e.g. classId then termId.
   - Acquire each advisory lock in that order with an implementation that guarantees invocation order (for example, sequential awaited lock statements over the sorted keys, or an equivalent database-side ordered loop).
   - Do not rely solely on an `ORDER BY` inside a derived table while invoking a volatile lock function in an unordered outer SELECT.
   - Keep the advisory key construction in `report-source-lock.ts`; do not duplicate the key expression in other modules.
   - Continue using transaction-scoped locks and `$executeRaw` for the void advisory-lock functions.

2. **Acquire both classes of an enrolment move as one lock set.**
   - Preserve the enrolment row lock/read needed to establish its current class and term.
   - Then acquire the current and destination class/term shared locks together through the common sorted multi-key helper.
   - Apply this to both `EnrolmentRepositoryImpl.update` and `StudentRepositoryImpl.moveEnrolment`.
   - Check other multi-key source-writer helpers/callers for the same split-acquisition pattern. One transaction must not acquire related source keys in an order that differs from the global order.

3. **Keep single-key paths and release semantics intact.**
   - Do not weaken the exclusive release lock or the shared source-writer lock.
   - Release must still acquire every requested class/term exclusive lock before its first source/card read.
   - Preserve the current source fingerprint, lifecycle checks, and tenant transaction boundaries.

## Required regression tests

Add real PostgreSQL tests using independent connections. Do not mock advisory locks.

At minimum:

1. A multi-class release requiring exclusive locks for classes A and B races with a move B → A. Prove both operations complete without deadlock and the outcome is serialized correctly.
2. Repeat with the reverse move A → B.
3. Exercise two multi-key shared-lock acquisitions supplied in opposite input orders and prove they acquire the same canonical order without deadlock.
4. Exercise a move while a release already holds one of the involved class locks, then verify the move waits and proceeds after release commits.
5. Keep the existing single-class writer-first and release-first concurrency cases passing.

Use observable PostgreSQL lock state/barriers rather than arbitrary sleeps to establish the ordering. A timeout may remain as a deadlock guard, not as the synchronization mechanism.

## Verification and handoff

- Run the focused concurrency suite and architecture suite.
- Run the full report-card test directory, full API test suite, typecheck and production build checks.
- Record exact commands and outcomes in the Piece 5 implementation note.
- Clearly separate local test results from GitHub Actions results. The reviewed commit currently has no push-triggered CI run; do not claim CI passed.
- Prisma validation and migration status/drift were reported blocked by the schema-engine HTTP 403. Keep these marked blocked unless successfully run in an environment with engine access.
- Do not run live tenant migrations.
- Do not open a PR, merge or rebase. Commit and push the correction to `feature/report-cards-r2.2`, then stop for another review.
