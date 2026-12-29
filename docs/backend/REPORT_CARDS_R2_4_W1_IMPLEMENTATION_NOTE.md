# Report Cards R2.4 W1: responsive released report-card web view (Issue #202)

Status: implemented on `feature/report-cards-r2.4-w1-web-view`, PR open against `feature/report-cards`, awaiting owner review. No schema, migration or dependency change. W2 to W6 not started. R2.3 lifecycle untouched.

## Routes and DTOs (no new routes)
| Route | Change |
|---|---|
| `GET /report-cards/:id` | Family and staff read a released card from the current released revision, never the mirror columns. Optional `?revision=<n>` selects a released or superseded revision, only while the card has a current release. Adds `revision: { number, state: "current" \| "superseded", releasedAt, supersededAt, currentNumber }`. |
| `GET /report-cards/:id/history` | Each version gains `state`. Family gets 404 once the card has no current released revision (withdrawn). Staff behaviour unchanged. |
| `GET /report-cards/:id/preview`, `/:id/pdf` | Staff branch of `loadCard` reads the same released content. Gate and renderer unchanged. |
| `GET /report-cards` | Unchanged. |

Contract types: `ReleasedRevisionInfo`, `ReportCardHistory`, and `revision`, `amended`, `amendedAt` on `ReportCardDetail` (`packages/contracts/src/report-cards.ts`).

## Authorization flow
1. `cardsViewWhere(access)` selects the card. Family scope requires a released pointer and an own or linked child. Staff scope is unchanged.
2. `currentReleased` resolves the revision the pointer names. Family without one gets the standard "Report card not found" 404.
3. With `?revision=n`: only `released` or `superseded` revisions of that card with `releasedAt` set. Drafts, withdrawn, discarded and other cards' revisions give the same 404.
4. The hand-listed projection (`released-report.view.ts`, `family-projection.ts`) builds the response.

## Policy interpretation (needs owner confirmation)
Superseded revisions are family-visible, labelled, only while the card has a current released revision. Withdrawing the current release hides the whole card from families, including history, which is a change from the earlier R2.2 test that kept history after a withdrawal. Nothing is deleted. Reverting is a one-line change in `ReportCardHistoryUseCase` and in `GetReportCardUseCase`. Showing superseded revisions after a withdrawal would need a per-revision visibility rule, which means schema work, so W1 does not do it.

## Canonical view model and W2 seam
`services/released-report.view.ts`: `releasedContent(rev)`, `releaseBlock`, `releasedCardView`. Web, staff reads, preview and PDF all read through it. `frozenBrandingFor(rev)` is the single W2 seam and returns `null` in W1. Branding and template are still read live when a page is rendered.

## Web
`ReleasedReportView` (page), `ReportCardViewer` (states, optional PDF), `ReleasedReportList`, rewritten `ReportCardPreviewDialog` and `ChildReportCardsList`. Pages `family/report-cards`, `family/report-cards/[id]`, `learning/report-cards` (was a stub), `learning/report-cards/[id]`. Query keys include school and persona, and the pages reset on a school change.

## Stale calls
Removed: `/report-cards/me`, `/my-children`, and the `pdfUrl` wait. Left for a follow-up because they serve the staff pages (R2.3 desk territory): `POST /report-cards/bulk`, `GET /bulk-status/:id`, `POST /:id/send`, `PUT /:id`, `POST /publish` with the old body.

## Limitations
- No family history list UI or endpoint. A superseded version is reached from the "amended" banner, one version back at a time.
- The staff `status` and `can` fields still come from the card row (R2.3 semantics). Only content comes from the released revision.
- Branding and template are live until W2.
- Staff pages still call the dead bulk/send/update routes.

## Tests
See the PR description for exact commands and results.
