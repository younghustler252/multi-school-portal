# R2.2 Piece 4 — Family History and API Compatibility

**Branch:** `feature/report-cards-r2.2`  
**Baseline:** current branch HEAD (Piece 3 approved; do not reset or branch from `refactor/modules`)  
**Scope:** R2.2 Piece 4 only  
**Status:** Ready for implementation

## Objective

Make family-facing report-card reads revision-aware while preserving the existing public API contract. Families must see only released report content and legitimate released history. Internal workflow states, drafts, review metadata, and staff-only reasons must never leak through family endpoints.

This piece is a read/API compatibility implementation. It does not build the Report Desk or change the report-card authoring workflow.

## Required product and data rules

1. **Current report source of truth**
   - Resolve the current family-visible report through the stable `ReportCard.releasedRevisionId` pointer.
   - Do not infer the current report from the newest revision, revision number, creation timestamp, or status ordering.
   - If the pointer is null, there is no current family-visible report for that slot.
   - Verify that the pointed revision belongs to the same ReportCard and is in the valid released state; rely on database invariants as well as application checks where appropriate.

2. **Family history**
   - History may include only released revisions and revisions that were previously released and later superseded.
   - Preserve chronological/revision ordering deterministically.
   - Expose the amendment indicator and amendment publication date for amended releases, using the canonical lifecycle/action data already implemented.
   - A withdrawn revision/report must not appear as a current family report. Do not expose withdrawn content as ordinary available history unless the existing approved product contract explicitly requires a family-visible withdrawal notice; if such a notice exists, expose only the notice/status/date and never withdrawn report content.
   - Do not expose drafts, submitted, under_review, returned, approved, discarded, replaced, or other internal workflow states to family clients.

3. **Family authorization and isolation**
   - Enforce authenticated family access using the existing family/guardian authorization model.
   - Verify the requested student is linked to the authenticated family account; never trust a student ID supplied by the client by itself.
   - Apply tenant and branch scoping consistently to both the ReportCard slot and every revision/history query.
   - Prevent cross-family, cross-student, cross-branch, and cross-tenant reads, including direct-ID and history endpoints.
   - Preserve the application's established not-found/forbidden response convention without revealing whether another tenant's or family's report exists.

4. **Data minimization**
   - Do not expose internal amendment/withdrawal reasons, reviewer comments, staff identities, audit payloads, action records, outbox data, or internal transition metadata.
   - Family DTOs must be explicit allowlists. Do not serialize Prisma models or revision/action objects directly.
   - Keep only fields already intended for family presentation plus the approved amendment label/date and released report content.
   - Ensure nested relations and error payloads cannot leak internal revision fields.

5. **API compatibility**
   - Preserve existing family-facing route paths, HTTP methods, query parameters, response envelope shape, and established field names wherever possible.
   - Adapt the service/repository layer behind existing endpoints to read from the released revision pointer.
   - Where a legacy response field cannot be populated safely from the released revision, document the exact field and compatibility decision; do not silently return draft/current-slot data as a substitute.
   - Do not introduce a second competing family API or perform broad frontend/API reconciliation.
   - Keep staff/admin endpoints behavior unchanged except where a shared query must be safely split into family and staff projections.

## Implementation tasks

1. Inventory the existing family report-card routes, controllers, services, DTOs/serializers, and authorization guards. Record the current route and response contracts in the implementation note before changing them.
2. Trace every family-facing current-report and history read path, including nested/alternate endpoints and direct report-card lookups. Identify shared repository methods that currently read mutable ReportCard slot fields or legacy report-card columns.
3. Implement a dedicated family read projection/service that:
   - resolves current content through `releasedRevisionId`;
   - retrieves only released/superseded history;
   - maps revision snapshots/content into the established family DTO;
   - exposes approved amendment label/date only;
   - excludes all internal workflow and audit data.
4. Update all family-facing routes to use that projection while preserving their existing contracts.
5. Add authorization checks for family-to-student ownership and tenant/branch scope before returning either current reports or history.
6. Review serializers, response mappers, nested relations, and error handling for accidental leakage.
7. Update API documentation or the existing endpoint contract documentation only where the actual family response contract changes. Explain any unavoidable compatibility exception.

## Required tests

Add focused automated tests using the repository's established test patterns. Include, at minimum:

### Current report resolution
- A current family report is sourced from `releasedRevisionId`, not the latest-created revision.
- A newer draft/open revision does not replace or leak into the family-visible current report.
- A null released pointer returns no current report, even when an open draft exists.
- A mismatched/corrupt pointer cannot return another ReportCard's revision.

### History and amendment presentation
- Released and previously released/superseded revisions appear in deterministic history.
- Amendment label/date appear only when applicable and match lifecycle data.
- Internal amendment/withdrawal reasons and staff-only metadata are absent.
- Withdrawn content is not returned as a current report; test the approved withdrawal-notice behavior if implemented.
- Internal-only statuses never appear in family responses.

### Authorization and isolation
- A family can read only a student linked to that family.
- Another family's student/report is denied or indistinguishably not found according to existing conventions.
- Cross-branch access is denied where branch scope applies.
- Cross-tenant access is denied.
- Direct-ID and history endpoints enforce the same ownership and scope checks.

### API compatibility and leakage
- Existing family routes and response envelopes remain compatible.
- Existing field names and expected null/empty behavior are preserved.
- Explicit DTO allowlists prevent revision internals, audit actions, reasons, reviewer notes, and outbox fields from appearing.
- Staff/admin report-card endpoints retain their existing behavior.

Prefer PostgreSQL integration tests for tenant scoping, relation filters, and revision-pointer behavior where the repository already has the required harness. Unit tests alone are insufficient for database isolation guarantees.

## Acceptance criteria

- Every family-facing current report read uses `releasedRevisionId` as its source of truth.
- Every family-facing history read is restricted to released/superseded history.
- No family response exposes internal workflow statuses or staff-only metadata.
- Family ownership, tenant, and branch isolation are enforced and regression-tested.
- Existing family API contracts remain compatible, with any unavoidable exception explicitly documented.
- Focused tests, relevant API suite, typecheck, and build pass.
- The implementation note records changed routes, before/after response mapping, authorization guarantees, test commands/results, and any remaining limitation. Distinguish developer-reported local results from CI results.

## Explicit exclusions

Do not implement or expand:
- R2.3 Report Desk UI, reviewer queue, submission/approval screens, or staff workflow UI.
- R2.4 Template Studio, PDF archive, rendering/storage redesign, or PDF job/worker changes.
- R0.6/R0.7 worker lifecycle or tenant migration rollout work.
- General frontend/API reconciliation, unrelated API cleanup, or repository-wide refactors.
- New family permissions or new workflow states.
- Changes to the approved lifecycle rules from Piece 3.

If an adjacent defect is discovered, record it separately for its correct roadmap stage; do not expand this piece's implementation scope.

## Handoff and stop condition

- Work only on `feature/report-cards-r2.2`; retain all prior R2.2 commits.
- Commit and push Piece 4 implementation and its implementation note to this same branch.
- Do not open a PR, merge, rebase, or begin Piece 5.
- After pushing, stop and report the commit SHA, changed files, exact test commands/results, and any blockers. Wait for independent review and explicit approval before proceeding.
