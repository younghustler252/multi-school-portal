# R2.2 Piece 4 — Deep Review Follow-up

**Branch:** `feature/report-cards-r2.2`  
**Reviewed commit:** `7165152c007478e0b59f001b5811954ede61e0d0`  
**Scope:** Piece 4 only. Do not begin Piece 5.

The implementation has a strong foundation: current family report content is resolved through `releasedRevisionId`, family DTOs are explicit allowlists, and the new PostgreSQL tests cover pointer integrity, family ownership, branch scope, tenant isolation, and draft/released separation. The following issues must be corrected before Piece 4 can be approved.

## Finding 1 — Family history disappears after a withdrawal

**Evidence**
- `cardsViewWhere()` applies `releasedRevisionId IS NOT NULL` to OWN/family access.
- `ReportCardHistoryUseCase.execute()` first loads the card using that filter, then explicitly returns not-found when a family has no current released pointer.
- `releasedHistory()` already retrieves released and superseded revisions for the card.
- The current withdrawal test checks history only after a later re-release. It does not test history while the report remains withdrawn.

**Why this is incorrect**
A withdrawal must remove the withdrawn revision from the current family report. It must not erase the family's access to earlier revisions that were legitimately released and are now `superseded`. The approved Piece 4 contract permits released and previously released/superseded history, while explicitly forbidding withdrawn report content. Hiding all history whenever the current pointer is null conflates current-report visibility with historical visibility.

**Required correction**
1. Separate family ownership/scope for history from the current-report visibility filter. For a family history lookup, enforce the same authenticated guardian-to-student or student-to-self relationship and tenant boundary, but do not require a non-null `releasedRevisionId` merely to load the slot.
2. Query only that card's `released` and `superseded` revisions with a valid release timestamp, as the existing repository method does.
3. If no eligible historical revisions exist, preserve the established not-found/empty convention without revealing drafts or another family's report.
4. If the current pointer is null because the latest revision was withdrawn, return only earlier released/superseded summaries. Never return the withdrawn revision, withdrawn content, withdrawal reason, or an internal workflow status.
5. Add PostgreSQL regression cases:
   - release revision 1, amend/release revision 2, withdraw revision 2, then family history still returns revision 1 only;
   - release revision 1, withdraw revision 1, then no withdrawn content is returned and the response follows the chosen empty/not-found convention;
   - an unrelated family still cannot retrieve this history.
6. Update the implementation note to explain the distinction between current visibility and historical visibility.

## Finding 2 — Class PDF job status is not actually staff-only

**Evidence**
- The implementation note says `GET /class-pdf/status/:jobId` is staff-only and unchanged.
- The route is guarded only by `report_cards.view`, which is also granted to family OWN scopes.
- `ClassPdfStatusUseCase.execute(jobId)` accepts no `Access` argument and performs no family rejection. Unlike `ClassPdfUseCase.execute()`, it does not call `isFamily()`.
- Therefore a guardian/student with `report_cards.view` can query job status for an arbitrary job ID.

**Required correction**
1. Enforce the same family prohibition for class-PDF job status as for class-PDF creation.
2. Pass the authenticated `Access` context from the controller into the status use case and reject family access using the existing not-allowed convention, or enforce an equivalent route-level staff-only guard consistent with the existing access model.
3. Add a regression test proving family access is rejected and authorized staff access still works.
4. Correct the implementation note's route inventory/authorization statement based on the verified final behavior.

## Verification and handoff

- Keep all changes limited to these Piece 4 findings and their focused tests/documentation.
- Run the two new PostgreSQL regressions and the complete report-card test suite, then the full API suite, typecheck, and build check.
- Record exact commands/results and distinguish developer-run local results from CI evidence.
- A GitHub Actions push run was not present for reviewed commit `7165152`; do not claim CI passed. Prisma validation/migration drift remains blocked by the previously reported schema-engine HTTP 403 unless successfully resolved.
- Stay on `feature/report-cards-r2.2`. Do not open a PR, merge, rebase, or start Piece 5.
- Push the corrections and updated implementation note, then stop for another independent review and explicit approval.
