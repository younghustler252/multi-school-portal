# Report Cards R2.4 W1: responsive released report-card web view (Issue #202)

Status: W1 implemented on `feature/report-cards-r2.4-w1-web-view`; PR open against `feature/report-cards`. No schema, migration or dependency change. The family-withdrawal interpretation below is OWNER-APPROVED by the S3/family-visibility decision on Issue #177 (owner decision: https://github.com/younghustler252/multi-school-portal/issues/177#issuecomment-8143446908). W2–W6 are included in the owner-directed consolidated R2.4 completion batch recorded on PR #209. R2.3 lifecycle untouched.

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

## Family visibility and withdrawal (OWNER-APPROVED)
The S3/family-visibility decision on Issue #177 is authoritative. Previously released revisions remain family-visible by default and are labelled as superseded/potentially outdated after an amendment. A school may explicitly withdraw family visibility without deleting the immutable revision or its audit history.

For W1, an explicit withdrawal of the report card's family visibility hides the whole card from family access, including its history and superseded revisions. The underlying revisions and audit records remain retained. This is the approved interpretation implemented here; it is not awaiting further owner confirmation and requires no additional schema rule. Family visibility remains scoped to the authenticated parent/student relationship and tenant.

## Canonical view model and W2 seam
`services/released-report.view.ts`: `releasedContent(rev)`, `releaseBlock`, `releasedCardView`. Web, staff reads, preview and PDF all read through it. `frozenBrandingFor(rev)` is the single W2 seam and returns `null` in W1. Branding and template are still read live when a page is rendered until W2 is completed.

## Web
`ReleasedReportView` (page), `ReportCardViewer` (states, optional PDF), `ReleasedReportList`, rewritten `ReportCardPreviewDialog` and `ChildReportCardsList`. Pages `family/report-cards`, `family/report-cards/[id]`, `learning/report-cards` (was a stub), `learning/report-cards/[id]`. Query keys include school and persona, and the pages reset on a school change.

## Stale calls (resolved in the integration close-out; see the R2.3 Piece 6 note)
Removed: `/report-cards/me`, `/my-children`, and the `pdfUrl` wait. Left for a follow-up because they serve the staff pages (R2.3 desk territory): `POST /report-cards/bulk`, `GET /bulk-status/:id`, `POST /:id/send`, `PUT /:id`, `POST /publish` with the old body.

## Limitations
- No family history list UI or endpoint. A superseded version is reached from the "amended" banner, one version back at a time.
- The staff `status` and `can` fields still come from the card row (R2.3 semantics). Only content comes from the released revision.
- Branding and template were live in W1; W2 freezes them for new releases (see `REPORT_CARDS_R2_4_W2_W6_IMPLEMENTATION_NOTE.md`).
- (Resolved later) The staff pages were moved to the real routes in the integration close-out.

## Tests
See the PR description for exact commands and results.
