# Report cards R2.2 Piece 3: revision lifecycle services

Branch `feature/report-cards-r2.2`. Scope: `REPORT_CARDS_R2_2_PIECE_3_IMPLEMENTATION_TASK.md`. No PR opened; Piece 4 not started.

## What changed

Review follow-up (`..._PIECE_3_DEEP_REVIEW_FOLLOWUP.md`): finding 1 (PD-10 column migration) was already satisfied; finding 2 (PD-17 open revisions) is fixed. See the PD-10 storage section and Ranking below.

| Area | Files |
|---|---|
| Migration | `apps/api/prisma/tenant-migrations/20261213090000_report_card_returned_is_open/migration.sql` |
| Domain | `modules/report-cards/domain/revision-lifecycle.ts`, `report-cards.errors.ts` |
| Repository | `repositories/report-card-revisions.repository.ts` |
| Services | `services/report-card-lifecycle.service.ts`, `services/report-card-release.service.ts` |
| Use cases | generate, publish/unpublish/amend, update-remarks, family read DTOs |
| Grades hook | `grades/usecases/sheet-transition.usecase.ts` (PD-10 on reopen) |
| Backfill | open-status list in the `open_unpointed` reconcile check now includes `returned` |

## Migration impact

`20261213090000` makes `returned` an open status. It rebuilds the one-open-revision-per-card partial index, adds the `returned -> draft` edge to the guard trigger (allowing `contentHash` to be cleared on that edge only) and adds `returned` to the pointer-coherence check. It rewrites no data. Piece 1 stated `returned` as non-open; this is the minimal documented adjustment so a returned revision has a coherent path back to `draft`.

## Transition table and pointer semantics

| From | To |
|---|---|
| draft | submitted, released, discarded |
| submitted | under_review, returned, draft |
| under_review | returned, approved |
| returned | draft |
| approved | released, replaced |
| released | superseded, withdrawn |
| superseded, withdrawn, replaced, discarded | terminal |

`ReportCard.openRevisionId` points at the single revision in `draft/submitted/under_review/returned/approved`. `releasedRevisionId` points at the single `released` revision. Both can be set (an amendment is being prepared while the original stays live). Pointers are changed only through `ReportCardRevisionsRepository.setPointers` inside the transaction that moves the status; the deferred DB constraint verifies them at commit. Every transition is application-checked (`assertMove`) and DB-checked (guard trigger), and each writes an append-only `ReportCardAction`.

## Temporary direct release

`POST /report-cards/publish` still works. It records the real publisher and time, a `ReportRelease` row (`all_required`, `manual`) and, per card, action `release` with step `direct_release_temporary`. No submit/review/approve actions are fabricated. This is temporary pending the R2.3 approval workflow. Template and branding references stay NULL until R2.4 creates those entities. Backfilled revisions keep NULL provenance with `origin=backfill`.

## All-required release (PD-3)

A class/term releases as a whole in one transaction. Every enrolled student must be in the request and ready, or already released with nothing open. If any is missing or not ready, nothing in that class is released and unaffected cards get reason `class_not_ready`. The response shape is unchanged. A subset request that used to partially publish now releases nothing. The per-card `report_cards.publish_incomplete` override is kept and stamped on the revision.

## Amend and withdraw (PD-9)

Both use the existing `report_cards.publish` permission and require a non-empty reason (`REPORT_CARD_REASON_REQUIRED`). No new permission keys.
- Amend creates revision N+1 (`amendment`, based on the released one) as a draft. The released revision and the family view are untouched until the amendment is released, which supersedes the old one.
- Withdraw moves `released -> withdrawn`, clears the released pointer, mirrors the legacy card to `draft` (so families cannot see it) and opens a `correction` draft based on the withdrawn revision. Re-release creates a new revision and release record.
- There are no new routes. Amend is a use case only; the existing unpublish route now withdraws.

## Source reopen (PD-10)

Storage: `SchoolSettings.reportReopenPolicy` is created by the committed Piece 1 migration `20261211090000_report_card_revisions` (`TEXT NOT NULL DEFAULT 'flag_outdated'` plus a CHECK limiting it to `flag_outdated`/`withdraw`; existing rows take the default, nothing is rewritten). Piece 3 adds no second migration for it: repeating the `ADD COLUMN` would fail on every tenant. A test asserts the column type, nullability, default and CHECK on a freshly migrated school, and that a bogus value is rejected.

`SheetTransitionUseCase` calls `onSourceReopened` in the same transaction as the sheet reopen. The school setting chooses:
- `flag_outdated` (default): released reports stay visible and are marked potentially stale (derived from the source fingerprint). An audit event is recorded.
- `withdraw`: every released card in the class/term is withdrawn with the real triggering actor.

## Family DTO (PD-11)

Family list rows and the detail DTO carry `amended` and `amendedAt` (released revision origin `amendment`/`correction`). Amendment and withdrawal reasons are never exposed. Staff DTOs are unchanged; the amendment-draft staff UI is R2.3.

## Ranking (PD-17)

When releasing an amendment changes a student's average, the class is recalculated and every other student with a released revision is reconciled. Released revisions are never modified. Per student whose position or class size differs from what their current revision shows:
- no open revision: a new `correction` draft (based on the released one) carries the new position;
- an open `draft`: that same draft is updated in place (snapshot and position columns only; remarks, number and history kept; action `rebuild`, step `class_positions_recalculated`). No second open revision is created;
- an open revision that is not a draft (`submitted`, `under_review`, `returned`, `approved`): it is never mutated and is returned as `blocked`. The release service then throws `REPORT_CARD_POSITION_RECONCILIATION_BLOCKED` (409, lists the blocked cards), which rolls back the whole release. Nothing is silently skipped, and a class cannot be released as reconciled while a locked revision holds an old ranking.

Students whose ranking did not change get nothing. Note that all-required release already refuses a class when another enrolled student has an open revision outside the release, so the update-in-place and blocked paths are a second line of defence (non-enrolled cards, direct service callers, and the future R2.3 flow if it relaxes all-required). They are covered by tests at the service level.

## Audit outbox

Events use the existing `AuditService`, which inside a tenant transaction enqueues to the per-school `AuditOutbox` in that same transaction. The consumer is the existing `AuditOutboxRelay` (idempotent by audit id). Nothing new was built. Only events emitted inside lifecycle transactions are transactional; the use-case-level `report_cards.published` and `remarks_saved` events are written after commit through the normal path.

## Locking

`ReportCardRevisionsRepository.lockCards` is the single `SELECT ... FOR UPDATE` point, ordered by id. It is where the Piece 5 advisory-lock rollout plugs in. No advisory locks were added.

## Verification

Developer-run locally (not CI), PostgreSQL `schoolos_test` through the safe test-database guard, which was not weakened:

| Command (from `apps/api`) | Result |
|---|---|
| `tests/report-cards/lifecycle.db.test.ts` | 18 pass, 0 fail |
| `tests/report-cards/revision-lifecycle.test.ts` | 4 pass, 0 fail |
| `tests/report-cards/revision-integrity.db.test.ts` | 24 pass, 0 fail |
| `npm test` (full suite, includes grades, architecture, guard and backfill tests) | 2322 pass, 0 fail, 0 skipped |
| `npm run typecheck` | clean |
| `npx tsc --outDir /tmp/claude-0/build-check` | exit 0 |

The DB lifecycle test covers: generation and regeneration numbering, direct release and no invented actions, all-required, rollback leaving no release/pointer/action/outbox rows, amend and withdraw permission/reason enforcement with the prior release immutable, PD-10 both policies, the PD-11 DTO with no reasons, PD-17 snapshots unchanged, append-only actions/releases, the outbox, and isolation between two test schools for every service entry point.

Not run, blocked: `prisma validate` and the migrate drift check, because the schema-engine download returns HTTP 403 in this environment. CI must run them. Nothing here is CI evidence.

## Limitations

- The R0.2 fail-closed migration gate is unproven (`scripts/apply-migration-to-existing-schools.ts` always exits 0). No tenant migration was run against a live school.
- The submit/review/approve transitions exist in the domain and DB but no service drives them until R2.3.
- Reads, PDFs and families still use the legacy columns, mirrored on every transition, until Piece 4.
- PD-10 `flag_outdated` has no state change of its own; staleness is derived.
