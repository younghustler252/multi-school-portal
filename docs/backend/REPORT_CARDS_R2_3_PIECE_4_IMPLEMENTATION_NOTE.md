# Report Cards R2.3 Piece 4: approved-only release and removal of the direct-publish bypass

Issue #129. Branch `feature/report-cards-r2.3`. Sync merge `0b8f827` (before `0b2b28a`, after `0b8f827`, `git merge --no-ff`, no conflicts, no rebase).

## 1. What changed

| Layer | Change |
|---|---|
| Domain | `revision-lifecycle.ts`: `draft` may only move to `submitted` or `discarded`. `draft -> released` is gone. `report-cards.errors.ts`: new `REPORT_CARD_NOT_APPROVED` (409). |
| Lifecycle service | `releaseDrafts` replaced by `releaseApproved`. Under the exclusive source lock it locks the cards, re-reads each open revision and requires: status `approved`, an effective approval (an `approve` action not referred to by an `invalidate`), `contentHash` equal to the recomputed hash, and (strict mode) submitter is not the releaser. Then one transaction writes the release, supersedes the previous released revision, moves `approved -> released`, sets pointers, appends the `release` action and the audit outbox events. A failure anywhere rolls all of it back. No `direct_release_temporary` step remains. |
| Release service | `ownReason` refuses anything not approved with the stable reason `not_approved` (with a plain detail), a stale or tampered approval with `not_approved`, and strict self-release with `separation_of_duties`. |
| Database | New forward-only migration `20261218100000_report_card_approved_only_release`: replaces `report_card_revision_guard()` so that draft cannot reach released, and any move to released needs an effective approve action. INSERT path (backfill of legacy released rows) is unchanged. Historical migrations are untouched. No `tenant.prisma` change. |
| Position recalculation (PD-17) | Generated or correction revisions created by recalculation are drafts and must go submit, review, approve, release. `excludeCardIds` is now empty so a stale position of a card released in the same request also gets a reviewed correction draft. `correction` origin triggers recalculation like `amendment`. |

## 2. Endpoint behaviour (`POST /report-cards/publish`, G5)

Contract kept: HTTP 200, `{published, guardiansTold, notifyError, results:[{id, ok, reason?, detail?[]}]}`, `report_cards.publish` required.

| Card state | Result |
|---|---|
| approved, effective approval, fresh sources, whole class in the request | released, `ok: true` |
| draft, submitted, under_review | `ok:false`, `reason:"not_approved"`, detail names the state. Nothing is written. |
| returned (history) | `not_approved` ("returned for correction") |
| approved but later invalidated, or content hash changed | `not_approved` |
| strict separation on and the caller submitted the revision | `separation_of_duties` |
| default mode and the caller submitted it | released; audit event `self_release` and `selfReleased` in `revisions_released` |
| another card of the class has an open revision outside the request | `class_not_ready` (all-required, PD-3) |

Response changes: new reasons `not_approved` and `separation_of_duties`; `revision_locked` is no longer returned for non-draft states. The incomplete-subjects override is now recorded on the `release` action reason and `ReportRelease.readiness.incompleteOverride`, not on the frozen revision.

## 3. Release entry points reviewed (former direct-release callers)

1. `POST /report-cards/publish` -> `PublishReportCardsUseCase` -> `ReportCardReleaseService.release` -> `ReportCardLifecycleService.releaseApproved`: the only release path; approved-only now.
2. `ReportCardLifecycleService.releaseDrafts`: removed (renamed and rewritten as `releaseApproved`).
3. Amend, withdraw, position recalculation: create drafts or withdraw; none release. `onSourceReopened` only withdraws.
4. Backfill: inserts already-released legacy rows (INSERT path, not a transition); unchanged on purpose.
5. Test fixtures `releaseAll`, `publishAll`, `publishIds`: rewritten to approve through the real lifecycle first (none deleted).
6. DB guard: rejects draft -> released and approved -> released without an effective approval, whatever the caller.
Family APIs read released revisions only and were not changed; `family-read.db.test.ts` passes and confirms no review states, reviewer identities or approval metadata.

## 4. PD-17 behaviour and findings

- Another open revision (submitted, under_review or approved) on a card outside the request blocks the whole class with `class_not_ready`; nothing is mutated (tested for each of the three states).
- A card released in the same request whose stored position changes gets a new correction draft (revision 3, new position); it cannot be released unapproved.
- Finding: the `createPositionDrafts` "blocked" branch is defensive and unreachable through the real release flow, because all-required refuses first.

## 5. Tests

New: DB-guard test in `revision-integrity.db.test.ts` (draft->released rejected; approved->released rejected without or with an invalidated approval; accepted with an effective one). New in `review-lifecycle.db.test.ts`: unapproved states refused via use case; return after approval blocks release; strict vs default separation; audit failure rolls the release back and leaves the revision approved. Rewritten: lifecycle, family-read, publish, http, review routes, source-lock concurrency, ordering and row-order fixtures; `revision-lifecycle.test.ts` asserts `draft -> released` is illegal. Exact results are in section 6.

New file `tests/report-cards/release-approved.http.db.test.ts` (real router and middleware, two real tenant schemas, 4/4 pass):
1. unapproved states refused over HTTP (draft, submitted, under_review, returned) with `not_approved`, state byte-identical;
2. an approved revision cannot be released by viewer, preparer or reviewer (403), state unchanged;
3. tenant isolation: school A's publisher cannot release or change school B's approved cards (403 on B's host, unknown ids inside A, review mutations refused); B's and A's revisions, pointers, actions and release records unchanged;
4. approved release through `POST /report-cards/publish` by an authorized publisher after submit, claim, approve over HTTP: response shape, released pointers, one release record, guardian visibility (404 before, 200 after) and privacy of card and history responses; a second publish adds no release.

## 6. Verification (local; CI NOT RUN for this branch)

From `apps/api` with the test env exported (disposable PG16 and Redis, TZ=UTC): `npm test` 2615 tests, 2615 pass, 0 fail; `npx tsc --noEmit -p .` exit 0; `npm run check:db-budget` committed 448, headroom 24, satisfied. Web checks not run (no web files changed). Prisma `generate` and `validate` are BLOCKED (schema engine download returns HTTP 403); there is no `tenant.prisma` change; migration drift is unverified. The R0.2 fail-closed tenant migration gate remains unproven and is a production blocker. No live tenant migration was run.

## 7. Limitations

- The new migration is applied only to disposable test schemas.
- Release is still all-required per class and term.
- Pieces 5 to 7 are not started.
