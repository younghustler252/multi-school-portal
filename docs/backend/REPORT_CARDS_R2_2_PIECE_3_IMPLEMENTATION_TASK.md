# Report Cards R2.2 — Piece 3: Revision Lifecycle and Services

**Target branch:** `feature/report-cards-r2.2`  
**Integration baseline:** `refactor/modules`  
**Scope:** Report Cards backend lifecycle/services only. This is Piece 3 of R2.2. Do not open a PR, merge, rebase, or begin Piece 4.

## Objective

Implement the application service layer that creates and manages report-card revisions on top of the revision schema and historical backfill completed in Pieces 1–2. The stable `ReportCard` row remains the family-facing slot; immutable revision records carry versioned report content; release records/actions preserve the audit trail.

Before coding, inspect the current schema, migration, backfill implementation, existing report-card generation/publish/unpublish services and routes, permission checks, tenant transaction conventions, and the R2.1 approved design. Reuse existing domain conventions. Do not create a parallel lifecycle implementation.

## Approved product decisions — binding

1. **Temporary direct-release compatibility:** Keep the existing authorized publisher and `POST /report-cards/publish` working. An authorized publisher may release a valid draft revision subject to existing permissions/readiness rules. Record the real release actor, timestamp, revision and release metadata. Do not fabricate submit, review, or approval actions. Mark this compatibility path as temporary pending R2.3 Report Desk.
2. **PD-3:** A release is all-required per class/term. Do not support partial class/term release. This is distinct from the existing per-card `report_cards.publish_incomplete` override, which remains in force.
3. **PD-9:** Amendment and withdrawal use the existing `report_cards.publish` permission. Do not introduce new permission keys. Record the actual actor and required reason.
4. **Backfill provenance:** Unknown historical actor/date/template/branding provenance remains null with `origin=backfill`; never infer or fabricate it.
5. **PD-10:** Persist and enforce the school-configurable source-mark-sheet reopening policy. Default behavior: previously released reports remain family-accessible while source marks are corrected, and are marked potentially stale. Alternative: automatically withdraw the affected released report when its source mark sheet is reopened. The schema/storage foundation belongs in this piece if not already present. Settings UI is out of scope. Do not add per-operation overrides unless an existing established convention requires it and the product decision is explicitly documented.
6. **PD-11:** Family-facing data identifies an amended report and its amendment date. Internal amendment/withdrawal reasons must not be exposed to family-facing responses. Withdrawn reports must not be exposed as current family reports. Preserve full internal history.
7. **PD-17:** When an amendment changes ranking, recalculate affected class positions while preserving historical revisions. Do not mutate another student's already-released revision in place. If another student's position changes, create the necessary new revision and route its publication through the normal release process.

## Required implementation

### A. Lifecycle domain model and transition rules

- Define and centralize the allowed revision state transitions using the statuses already in the schema. Do not scatter ad hoc status updates across route handlers.
- Resolve the lifecycle gap discovered during earlier review: `returned` revisions must have a coherent reopen/resubmit path and must be represented consistently by the open-revision pointer/uniqueness rules. Review the existing partial unique index, pointer consistency trigger, and schema status checks; if a Piece 1 invariant needs adjustment, make only the minimum directly required change and document it in this piece's notes.
- Reject illegal transitions with the project's established domain/API error shape.
- Enforce one open revision per stable report-card slot and maintain `openRevisionId` consistently. A released revision must be the only current released revision for that slot and must agree with `releasedRevisionId`.
- Treat released revision content as immutable. Amendments create a new revision based on the currently released revision; they never overwrite released content.
- Use immutable `ReportCardAction` records for lifecycle events. If an action is invalidated or superseded, append a compensating/reference action; never update or delete historical action rows.
- Ensure each action records the actual actor when known, action type, timestamp, target revision and relevant reason/metadata. Do not manufacture actor identities or historical timestamps.

### B. Generation and draft revision creation

- Route all report-card generation through a service that creates or updates a draft revision rather than writing report content directly onto the stable `ReportCard` row.
- Capture the report snapshot, source fingerprint, marks/remarks/position, template and branding references/snapshots, incomplete override and missing-subject metadata using the approved schema and existing validators.
- Validate tenant, school, branch, student, class, term and report-card ownership before creating or changing a revision.
- Ensure regeneration behavior is explicit and safe: update an existing mutable draft only where the lifecycle rules permit; otherwise create a new revision with correct `revisionNumber` and `basedOnRevisionId`. Never mutate a non-draft revision.
- Do not invent template/branding provenance for backfilled revisions.

### C. Release service and temporary compatibility path

- Implement one authoritative release service used by the existing publish route and any internal caller.
- Enforce existing publisher authorization and readiness rules, including the per-card incomplete override permission.
- Enforce all-required class/term release: calculate the required report-card set and reject a release if any required card is not ready. Do not partially release a class/term.
- In one tenant-scoped transaction, persist the release record, immutable release/action audit events, revision release status and release timestamp, and stable slot's released pointer; clear the open pointer only according to the approved state model.
- Ensure a failed transaction leaves no partially published set, dangling pointer, or orphan release record.
- Do not create fake submit/approve/review actions. The direct-release action must identify the actual publisher and be documented as temporary compatibility pending R2.3.
- Preserve the existing endpoint contract and response shape unless a change is essential; if essential, document compatibility impact and add route-level regression coverage.

### D. Amendments and withdrawals

- Amendment must require existing `report_cards.publish` permission and a non-empty reason. Create a new draft revision based on the released revision, preserve the previous released revision, and retain the reason internally.
- Withdrawal must require the same existing permission and a non-empty reason. Append immutable action/release history as appropriate, update the stable slot pointer/status consistently, and ensure family reads no longer return the withdrawn report as current.
- Keep withdrawal and amendment reasons internal; do not serialize them in family-facing DTOs.
- A later corrected/reissued report must be represented by a new revision/release, not by restoring or editing the withdrawn revision.
- Implement PD-10 reopening behavior through a shared service path: default policy marks affected released reports stale while preserving family access; configured auto-withdraw policy withdraws them using the actual triggering actor when available and a truthful system actor only where the established audit model supports it. Do not fabricate a human actor.

### E. Ranking/position integrity (PD-17)

- Identify the existing class-position calculation and all report-card generation/amendment call paths.
- When an amendment changes ranking inputs, recalculate the affected class/term cohort.
- Preserve every already-released revision. Create new draft revisions for other students whose positions change; do not silently mutate their released snapshots.
- Ensure those affected revisions follow the same normal release requirements and cannot bypass all-required class/term release.
- Add focused tests proving the original released snapshots remain unchanged and the recalculated positions appear only in the newly created revisions.

### F. Audit outbox

- Implement the audit outbox/event dispatch boundary required by the approved design, using existing project outbox conventions if present.
- Persist outbox records transactionally with the lifecycle mutation so a committed lifecycle change cannot lose its event.
- Make dispatch/retry idempotent and avoid duplicate externally visible side effects.
- Do not introduce a new queue/worker architecture or perform unrelated R0.6/R0.7 worker work. If an existing worker is required to consume the outbox and is not available, implement the durable outbox contract and document the consumer dependency without expanding scope.

## Required tests

Add/update focused tests covering at least:

- Valid and invalid transitions, including returned → editable/resubmittable flow.
- Open/released pointer consistency and one-open/one-released constraints through service operations.
- Generation creates a draft revision and never mutates released revision content.
- Regeneration behavior and revision numbering/base-revision linkage.
- Release authorization, readiness, all-required class/term atomicity, per-card incomplete override, and unchanged publish-route compatibility.
- Release transaction rollback leaves no partial release, pointers, or audit/outbox artifacts.
- Amendment permission/reason enforcement, immutable prior release, and internal-only reason handling.
- Withdrawal permission/reason enforcement and family invisibility of withdrawn current reports.
- PD-10 default stale-but-visible behavior and configured auto-withdraw behavior.
- PD-11 family DTO amended label/date without internal reasons.
- PD-17 cohort recalculation creates new revisions for changed positions without mutating previously released snapshots.
- Action immutability and outbox transactional/idempotent behavior.
- Tenant/branch/student/class/term ownership isolation for every service entry point.

Use PostgreSQL integration tests for transactional, constraint, pointer, and outbox behavior where SQLite/unit mocks cannot establish the invariant. Tests must use the safe test-database helper introduced in Piece 2. Do not weaken or bypass that guard.

## Documentation

Add a concise Piece 3 implementation/verification note under `docs/backend/` documenting:
- lifecycle transition table and pointer semantics;
- temporary direct-release compatibility;
- all-required class/term release behavior;
- amendment/withdrawal permission and reason policy;
- PD-10 policy behavior;
- PD-11 family presentation boundary;
- PD-17 cohort revision behavior;
- outbox contract and any consumer dependency;
- test commands/results and any blocked validation, clearly separating developer-reported results from CI evidence.

Update the report-card backend module documentation only where necessary to describe the implemented lifecycle services. Do not rewrite unrelated documentation.

## Scope exclusions

- No R2.3 Report Desk UI, reviewer queue, approval workflow, or new approval permissions.
- No R2.4 Template Studio, PDF archive, or tenant queue-isolation work.
- No R0.6/R0.7 worker lifecycle or new worker architecture.
- No concurrency/advisory-lock rollout work reserved for Piece 5, except preserving service transaction boundaries and documenting the lock integration point.
- No family history/API compatibility project reserved for Piece 4, except the minimum DTO behavior explicitly required above for PD-11 and withdrawn-report safety.
- No repo-wide frontend/API reconciliation, unrelated cleanup, or unrelated module changes.

If a shared dependency is essential, stop and document the exact dependency and why it blocks this piece; do not silently expand scope.

## Completion and handoff

- Work only on `feature/report-cards-r2.2`; do not commit to `refactor/modules`.
- Keep commits focused and push them to the existing R2.2 branch.
- Do not open a PR, merge, rebase, or start Piece 4.
- Report changed files, migration impact, transition rules, tests actually run, exact results, and any limitations.
- Stop after Piece 3 and wait for independent review and explicit approval before proceeding.
