# Report cards R2.2 Piece 4: family history and API compatibility

Branch `feature/report-cards-r2.2`. Scope: `REPORT_CARDS_R2_2_PIECE_4_IMPLEMENTATION_TASK.md`. No PR opened; Piece 5 not started. No schema change and no migration.

## Inventory before the change

All routes are under `/api/v1/report-cards`, guarded by `authenticate`, `requireTenant` and `report_cards.view`. Families (guardian or student persona, scope `OWN`) use these:

| Route | Before (family) |
|---|---|
| `GET /` | rows from the legacy `ReportCard` columns, filtered by legacy `status in (published, sent)` |
| `GET /:id` | same, plus `amended`/`amendedAt` |
| `GET /:id/preview`, `GET /:id/pdf` | snapshot and remarks from the legacy columns |
| `GET /class-pdf`, `/class-pdf/status/:jobId`, `/overview`, `PUT /:id/remarks`, publish, unpublish, generate | staff only (families refused); unchanged |

The shared filter was `cardsViewWhere` (`services/report-card-scope.ts`), used by list, get, preview, pdf and remarks. There was no history route.

## What changed

| Area | Change |
|---|---|
| `cardsViewWhere` (OWN) | family visibility is now `releasedRevisionId IS NOT NULL` (was legacy `status in published/sent`). Staff branches unchanged. |
| `ReportCardRevisionsRepository.currentReleased(cardIds)` | resolves the current revision through the `releasedRevisionId` pointer and only accepts it if it belongs to that card and is `released`. Never newest-by-number or by status. |
| `ReportCardRevisionsRepository.releasedHistory(cardId)` | revisions of one card with status `released` or `superseded` (and a release date), by revision number. |
| `services/family-projection.ts` (new) | hand-written allowlist mappers `familyListRow`, `familyCard`, `familyHistory`. Nothing is spread from a Prisma row. |
| List, get | family reads use the projection over the released revision. Staff code paths are untouched. |
| Preview, PDF | for families, snapshot and remarks come from the released revision and are never marked DRAFT. Staff keep the legacy columns. |
| `GET /:id/history` (new) | additive sub-route of the existing resource (same guard). Returns the family-safe version list. It is not a second family API. |

## Response mapping (family)

Field names, envelope and null behaviour are unchanged for list and get.

| Field | Source now |
|---|---|
| `teacherRemark`, `principalRemark`, `totalScore`, `averageScore`, `position`, `outOf`, `snapshot` | released revision |
| `publishedAt` | released revision `releasedAt` |
| `generatedAt` | `snapshot.generatedAt` of the released revision |
| `amended`, `amendedAt` | revision origin `amendment`/`correction` and its `releasedAt` |
| `status` | `sent` when the legacy delivery mirror says `sent`, otherwise `published`. It is a delivery label, not a workflow state. |
| `student`, `class`, `term` | the card slot and its relations (not mutable report content) |

Compatibility decisions:
- `generatedAt` is read from the snapshot because revisions have no generation timestamp. Same value as before for generated and backfilled cards that carry it; `null` if a snapshot lacks it.
- `status` for families is derived, not copied, so a legacy `draft` mirror can never surface.
- The family list `meta.total` counts cards with a released pointer. A card whose pointer fails validation is dropped from `data` but still counted in `total`. This can only happen if the database invariants are bypassed.
- A card with a null pointer, or a pointer that fails validation, is "not found" on every family read.

History response: `{ id, student{id,name}, term, current, versions: [{ revision, current, releasedAt, totalScore, averageScore, position, outOf, amended, amendedAt }] }`, oldest first. Versions are summaries; past content is not exposed. Withdrawn, draft, submitted, under_review, returned, approved, replaced and discarded revisions never appear. History of a card with no current release is "not found" for families, so withdrawn content and a withdrawal notice are not exposed (the existing contract has no family-visible withdrawal notice).

## Authorization guarantees

- The card is always found through `cardsViewWhere`, which for a guardian requires a `StudentGuardian` link to the authenticated guardian, and for a student requires `studentId = me`. A `studentId` query value cannot widen this (tested).
- Branch scope (staff `BRANCH`) is applied by the same filter to get and history. Tenant isolation is the per-school schema.
- Every family response is a not-found error for another family's card, an unknown id, a card with no release, and another school's card (same error and status).
- History is queried by the card's own id, and each revision is re-checked to belong to it.
- The database already refuses a pointer to another card's revision (composite foreign key) and to a non-released revision (pointer check at commit); both are tested.

## Tests

New PostgreSQL file `tests/report-cards/family-read.db.test.ts` (10 tests): current from the pointer not the newest draft; null pointer; withdrawal; pointer invariants; history ordering and amendment label/date; withdrawn exclusion; key allowlists with a forbidden-field scan; family, student and unlinked-guardian isolation; branch scope; cross-school isolation; staff shape unchanged. Existing unit tests were updated for the new filter and the revision-backed family reads.

## Verification

Developer-run locally, PostgreSQL `schoolos_test` through the safe guard (not weakened). Not CI evidence.

| Command (from `apps/api`) | Result |
|---|---|
| `npx tsx --import ./tests/setup/env.ts --test tests/report-cards/family-read.db.test.ts` | 10 pass, 0 fail |
| `npx tsx --import ./tests/setup/env.ts --test tests/report-cards/*.test.ts` | 119 pass, 0 fail (before adding the new file) |
| `npm test` (full suite) | 2332 pass, 0 fail, 0 skipped |
| `npm run typecheck` | clean |
| `npx tsc --outDir /tmp/claude-0/build-check` | exit 0 |

`prisma validate` and the migrate drift check are still blocked here (schema-engine download returns HTTP 403) and were not run; CI must run them.

## Limitations and adjacent items

- Staff list/get still read the legacy mirror columns; moving staff reads onto revisions belongs to R2.3.
- The family version list has no per-version content or PDF; add it only if the product asks.
- The legacy `status` filter on the family list still applies to the mirror column.
- Not re-verified: PDF cache keys for family downloads (they hash the snapshot, so a released amendment produces a new key).
