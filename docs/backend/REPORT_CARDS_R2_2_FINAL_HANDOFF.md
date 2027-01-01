# Report Cards R2.2: Final Integration-Readiness Handoff

Status: **review complete, awaiting the owner's separate explicit final-integration approval.**

Metadata reconciled against live refs on 2026-12-16 (see section 2). Code and tests are unchanged since `971ae1e`; every commit after it is documentation only. The local check results in section 4 were run at `77d4afc` and are not re-labelled: the later commits (`67b19a0`, `a0d9b24`, and the reconciliation commit that carries this edit) add only files under `docs/backend`, so they cannot change those results, but the checks were not re-run on them.
No PR opened, nothing merged or rebased, no live tenant migration run.

## 1. Recommendation

**NOT READY TO MERGE AND ROLL OUT. Code-ready locally, with hard release prerequisites outstanding.**

Reviewed code, tests and typecheck are green locally. The recommendation is not READY FOR FINAL OWNER APPROVAL without conditions, for these reasons:

1. **R0.2 fail-closed tenant migration gate is NOT proven (hard rollout blocker).** See section 6.
2. **Prisma validate, generate and migrate status/drift are BLOCKED** (schema-engine HTTP 403). Drift is unverified.
3. **No CI run exists for this HEAD.** CI has no `workflow_dispatch` and no push trigger for this branch, so a run needs a PR, which is forbidden. Missing CI is NOT a pass.

The owner may approve merging the code into `refactor/modules` while treating (1) as a gate on applying the two R2.2 migrations to live tenants. That is the owner's decision. Items (2) and (3) should be closed on the first CI run after a PR is opened, which the owner must authorise.

## 2. Exact range

Reconciled against the live branch refs (`git ls-remote`) immediately before this commit.

| Item | Value |
|---|---|
| Feature HEAD when reconciled (`feature/report-cards-r2.2`) | `a0d9b245fe9628e58b6f46a07884a73058738667` (owner's metadata-reconciliation task doc) |
| Parent commits in the handoff history | `67b19a02473e9a21e28377755617ecf879658ea2` (first handoff report), `77d4afcfed187f91977bf40c51eb0999defbaac5` (HEAD the local checks in section 4 ran on) |
| Last code or test commit | `971ae1e` (Piece 5 P5-02 fix) |
| `refactor/modules` | `6a315106f4167c5caebb10f649b4530789cd9805` |
| Merge-base | `8aa9d7e5f0c9f9f7fe85ed3bf3f42c88ef83ad9f` |
| Ahead / behind at `a0d9b24` | 31 ahead, 4 behind |
| Diffstat merge-base to `a0d9b24` | 82 files changed, +16759 / -354 |
| After the reconciliation commit that carries this edit | 32 ahead, 4 behind; still 82 files (this commit modifies an existing file, so adds none); the insertion total rises by this edit's size. Its SHA is reported in the push report, not inside this file |

Earlier figures, for traceability: at `77d4afc` the range was 29 ahead and 80 files, +16583 / -354; at `67b19a0` it was 30 ahead and 81 files, +16711 / -354.

Modules-only commits (not in this branch): 6a31510 (merge of PR #119, R3.1 payroll advisory lock proof), 1e99584 (R3.1 lock fix), 0633dab (R0.6 bounded idempotent job orchestration), cb57f30 (R0.7 worker start-up and shutdown).

Overlap with the modules side: only `apps/api/package.json` (modules adds `load:sweep`) and `apps/api/tests/helpers/test-database.ts` (modules adds a `createTestSchool({schemaName})` option). A trial merge is textually clean (`git merge-tree`), see section 5.

Commits in range: Piece 1 76105b4, ba51b71, 9d7365d, 93ef643; Piece 2 69dbbdc..1f19218; Piece 3 0cbaeb5..64f9c87; Piece 4 7165152..cee2426; Piece 5 09e202f, 88fe2b7 (P5-01), 971ae1e (P5-02). Owner doc commits are interleaved.

Commits added after Piece 5 approval, all documentation only: `77d4afc` (owner's final integration readiness task doc), `67b19a0` (the first final handoff report), `a0d9b24` (owner's metadata reconciliation task doc), then the reconciliation commit carrying this edit. No application code, migration, test, package or CI file changed in any of them: **no unexpected commits**.

### Piece 1 and Piece 2 documentation evidence (resolved)

There is no `..._PIECE_1_IMPLEMENTATION_NOTE` or `..._PIECE_2_IMPLEMENTATION_NOTE` file. Re-checked against the committed artifacts; no retrospective note is written and nothing is claimed that does not exist.

- **Piece 2 (adequately documented).** Rollout and decisions: section "Rollout: revisions backfill (R2.2 piece 2)" added to `docs/backend/modules/report-cards.md` in `69dbbdc` (sequence, classification, deviations from the design, operational checks and rollback, B3 remediation, R0.2 limitation). Review and verification: `REPORT_CARDS_R2_2_PIECE_2_REVIEW_FOLLOWUP.md`, `..._PIECE_2_DEEP_REVIEW_FOLLOWUP.md`, `..._PIECE_2_VERIFICATION_FOLLOWUP.md` and `..._PIECE_2_VERIFICATION_REPORT.md` (recorded test totals, a mutation check of the B4 regression test, limits). Implementation: `69dbbdc`, `2770fa0`, `c6b6165`, `d1441fa`, with `backfill.db.test.ts`.
- **Piece 1 (documented by design basis, code and tests, with no per-piece task, note or verification document).** Decisions: `REPORT_CARDS_PHASE0_DESIGN.md` (immutable revisions and revision history, lines 57, 97, 115). Implementation: commits `76105b4`, `ba51b71`, `9d7365d`, `93ef643` (migration `20261211090000_report_card_revisions`, `tenant.prisma`, generated client). Verification: `tests/report-cards/revision-integrity.db.test.ts`, which grew with each correction and now has 22 tests, and `migration.db.test.ts`; both pass in the local results in section 4. Piece 1 has no written verification report of its own; its recorded evidence is the commit history and the current passing tests, which also re-verify it as part of the consolidated review.
- **Classification:** the missing standalone note filenames are a **non-blocking documentation convention gap**. No material implementation or verification evidence for either piece is missing; the migration, tests and current results are all committed. The only thing absent is the per-piece prose summary, which the owner may request separately if wanted.

## 3. Consolidated review table

Result is PASS only where code was read and a test passed locally. Nothing here claims CI or Prisma validation.

| # | Item | Evidence | Result |
|---|---|---|---|
| 1 | Slot and pointer integrity | Migration `20261211090000_report_card_revisions`: unique revision number L70, composite unique (reportCardId, id) L72, composite FKs L80/81/107/115/116, deferred pointer-coherence triggers L224/226. Tests `revision-integrity` (pointer to another card's revision, withdrawn pointer, restricted delete), `migration.db.test.ts` | PASS (local) |
| 2 | Revision lifecycle, append-only actions/releases, triggers, indexes | One-released partial index L75, one-open L76, `ReportCardRevision_guard` L197, append-only triggers L234-240, `ReportCardAction_refers_check` L253. Follow-up migration `20261213090000_report_card_returned_is_open` includes `returned` in the open index. Tests: integrity file, `migration.db.test.ts` (10) | PASS (local) |
| 3 | B1-B4 backfill, idempotency, provenance | `migration/report-card-backfill.ts` (B4 precedence L43, B3 L44, B1 L46, B2 L47). `backfill.db.test.ts`: idempotent re-run, never overwrites pointers, unknown actor/date stay NULL, reconcile fails on unresolved B4 | PASS (local) |
| 4 | Release, amend, withdraw, position recalculation | `report-card-lifecycle.service.ts` amend L122, withdraw L146, releaseDrafts L181, createPositionDrafts L217; `report-card-release.service.ts` release L38. Lifecycle DB tests incl. PD-10, PD-17 (rollback on blocked class) | PASS (local) |
| 5 | Family reads limited to released/current history, no withdrawn or workflow leakage | `revisions repository` releasedOf L79, releasedHistory L95; `family-projection.ts` hand-listed allowlists L15/26/38. Family tests and HTTP tests: withdrawn card gives 404, amendment in preparation is invisible, no workflow fields | PASS (local) |
| 6 | API compatibility, family/staff authorization, class PDF status protection | Routes: `/class-pdf` L27 with feature gate, `/class-pdf/status/:jobId` L28, `/:id/history` L33, `/:id/pdf` L35. `ClassPdfStatusUseCase` refuses family. Tests `render.test.ts` L237, `report-cards.http.db.test.ts` (22). ASSIGNED scope not exercised over HTTP | PASS with noted limits (local) |
| 7 | REM-010 fingerprint and shared/exclusive locking | `report-source-lock.ts`; fingerprint covers sheets, class subjects with staff, class-list students; writers shared, release exclusive. `source-lock.concurrency.db.test.ts` (21), architecture test (36) | PASS (local) |
| 8 | Canonical key ordering and global enrolment-row-before-advisory-lock order | Dedupe and sort by code unit, one awaited `$executeRaw` per key; enrolment rows `FOR UPDATE ORDER BY id`, then keys, then class rows. `ordering` (12) and `row-order` (8) tests, including the three-transaction cycle and a documented hazard test showing 40P01 without the rule | PASS (local) |
| 9 | P5-02 transaction API enforcement and concurrency regressions | `EnrolmentLockOrder` throws on row-after-source or uncovered destination; `update`/`moveEnrolment` reuse the locked row; stale pre-read gives 409 `ENROLMENT_CHANGED`; promotion-versus-move races | PASS (local) |
| 10 | REM-013 migration and HTTP coverage | `migration.db.test.ts` (10) on a populated pre-revision school; HTTP test (22) over real middleware. The HTTP test mounts the middleware order on a small app, not `app.ts` | PASS with noted limit (local) |
| 11 | REM-014 generated Prisma typing | `card-table.ts` uses `Prisma.ReportCardGetPayload`, `Prisma.ReportCardDelegate`, `satisfies Prisma.ReportCardInclude`; no handwritten delegate. `tsc --noEmit` exit 0. **Generated client freshness cannot be proven by regeneration.** Static check only: `tenant.prisma` and `generated/tenant/schema.prisma` agree after whitespace, comment and ordering normalisation | **BLOCKED** (freshness); typing PASS locally |
| 12 | No unintended schema, migration, permission or unrelated-module changes | Only two added migration directories, none edited. No permission-seed files changed. Non-report-cards source changes are the REM-010 writers only (class, enrolment, student, session repositories and interfaces; promotion, update-enrolment and transfer-student use cases; grades sheets repository and sheet-transition use case; `report-source-lock.ts`), plus the offline `scripts/report-card-backfill.ts`, a `package.json` script and the test-database guard | PASS |

## 4. Checks run (LOCAL only)

Run at HEAD `77d4afc` (code identical to `971ae1e`; later commits are documentation only and the checks were not re-run on them). Environment: local PostgreSQL 16 and Redis, `NODE_ENV=test TZ=UTC PGTZ=UTC`, from `apps/api`.

| Check | Result |
|---|---|
| Source-lock concurrency, row-order, ordering, architecture, HTTP, migration, backfill files | 127 tests, 127 pass, 0 fail, exit 0 |
| `tests/report-cards/*.test.ts` | 241 tests, 241 pass, 0 fail, 0 skipped, exit 0 |
| Full API suite `npm test` | 2444 tests, 526 suites, 2444 pass, 0 fail, 0 cancelled, 0 skipped, 196.7 s |
| `npx tsc --noEmit -p .` | exit 0 |
| Production TS build check `npx tsc -p . --outDir <tmp>` | exit 0. `npm run build` was not run as written because its `prebuild` is `prisma generate` (blocked) |
| `npm run check:db-budget` | satisfied (committed 448, headroom 24), exit 0 |
| `npm run prisma:generate:tenant` | **BLOCKED**, exit 1, HTTP 403 fetching engines |
| `npx prisma validate --config=prisma.tenant.config.ts` | **BLOCKED**, HTTP 403 |
| `prisma migrate status` / drift | **BLOCKED**, same 403. Drift UNVERIFIED |

Local-only caveat: `tests/attendance/migration.db.test.ts` fails by one hour under the local Africa/Lagos timezone. It fails identically on the clean baseline and passes under `TZ=UTC`, which CI uses. It is unrelated to R2.2.

### CI (reported separately)

**NOT RUN, for every commit on the branch including the current HEAD.** GitHub returns zero check-runs and no push-triggered workflow run for the branch, and none for `77d4afc` or later commits. `.github/workflows/ci.yml` triggers only on push to `main` and `refactor/modules` and on `pull_request`, with no `workflow_dispatch`. Obtaining a run needs a PR or a workflow change; both are outside this task's constraints. No CI result is claimed.

## 5. Extra evidence: trial merge (not a required check)

A throwaway detached merge of `refactor/modules` (6a31510) into HEAD was built with `git merge-tree` in a temporary worktree (since removed; no branch or ref changed). `git merge-tree` reported no conflicts, `tsc --noEmit` exit 0, and the report-cards tests plus `tests/finance/payroll-advisory-locks.db.test.ts` gave 260 tests, 260 pass, 0 fail. A first run showed 98 failures; the cause was my local PostgreSQL having stopped (ECONNREFUSED), not the merge. It passed after restarting the database. This covers only those suites, not the full suite on the merged tree, and is local evidence only.

## 6. R0.2 fail-closed tenant migration gate: NOT PROVEN (hard rollout blocker)

- R0.2 appears only in design and verification docs (`REPORT_CARDS_PHASE0_DESIGN.md` L417, L594, L629), which state "Per-tenant runner does not fail closed (R0.2 open)".
- There is no R0.2 gate implementation or test on this branch or on `refactor/modules`.
- `apps/api/scripts/apply-migration-to-existing-schools.ts` (L80-90) catches a per-school failure, rolls back that school, logs a failure, continues with the next school and ends with `process.exit(0)`. It is not fail-closed, it is identical on `refactor/modules`, and no test references it.
- `tenant-schema-builder.ts` (new-school builder) applies migrations with the tracking row in one transaction and rethrows. That covers new schools only.

**Consequence:** the R2.2 expand migration is a one-shot by design (a second run fails as a whole). Running it through a runner that can report success after a partial failure could leave some tenants unmigrated while the new application code expects the revision tables. **Do not apply the R2.2 migrations to live tenants** until R0.2 is implemented and tested, or until the owner approves a manual per-tenant procedure with verification of every school.

## 7. Rollout blockers

1. R0.2 not proven (section 6).
2. Prisma generate, validate and migrate status/drift unverified (403). Needed: a run in an environment that can reach the Prisma engine host.
3. No CI result for HEAD.
4. Rollout checklist: the historical backfill and reconcile must run clean per school before release; cards generated before Piece 5 need regeneration before release (see F-3).

## 8. Deferred and carried-forward findings (none fixed here)

| ID | Finding | Owner / stage |
|---|---|---|
| REM-009 / REM-011 | PDF job tenant isolation | R2.4 |
| - | R2.3 Report Desk, R2.4 Template Studio / PDF archive | R2.3, R2.4 |
| - | R0.6 / R0.7 worker work (the modules branch already has the first versions) | R0.6, R0.7 owners |
| F-1 | `NotificationDispatchService` reads optional dep `transaction`, but the container registers `tenantTransaction`; guardian notification after release fails (surfaced as `notifyError`, the release still succeeds) | Notifications owner |
| F-2 | Student identity and name are not part of the source fingerprint | Later product decision |
| F-3 | Cards generated before Piece 5 carry a sheets-only fingerprint and cannot be released until regenerated | Rollout checklist |
| F-4 | `/pdf` plan gate runs before the ownership check | R2.4 |
| F-5 | `deleteClassIfUnused` and draft score saves take no source lock (draft sheets are not report source data) | Documented, R2.2 owner |
| - | Temporary direct draft-to-released publish route | R2.3 |
| - | `EnrolmentLockOrder` would throw a P5-02 `Error` if a completed enrolment is reopened mid-promotion (extreme edge) | R2.2 owner, later |
| - | ASSIGNED scope not exercised over HTTP; HTTP tests do not mount `app.ts` | Test follow-up |
| - | Local attendance timezone test (environment, baseline) | Attendance owner |
| - | No standalone Piece 1 / Piece 2 implementation-note files (resolved in section 2 as a non-blocking convention gap) | Owner, optional |

## 9. Changed-file inventory

82 files, +16759 / -354, merge-base 8aa9d7e to `a0d9b24` (see section 2 for the figure after the reconciliation commit). Regenerate with `git diff --stat 8aa9d7e..HEAD`. Groups:

- Prisma: `prisma/tenant.prisma`, generated tenant client, two added migrations (`20261211090000_report_card_revisions`, `20261213090000_report_card_returned_is_open`).
- Report-cards module: revision repositories, lifecycle and release services, family projection, routes, backfill, typed card table.
- REM-010 writers: `report-source-lock.ts`, class, enrolment, student and session repositories, promotion / update-enrolment / transfer-student use cases, grades sheets repository and transition use case.
- Scripts and config: `scripts/report-card-backfill.ts`, `apps/api/package.json` script entry.
- Tests: `tests/report-cards/*` (revision, lifecycle, backfill, family, HTTP, migration, source-lock), test-database guard.
- Docs: piece tasks, notes, reviews, this handoff.

## 10. Stop point

Awaiting the owner's explicit final-integration approval. No PR, merge, rebase or live migration will be performed without it.
