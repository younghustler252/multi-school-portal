# Report Cards R2.2 — Piece 2 Review Follow-up

Branch: `feature/report-cards-r2.2`
Review baseline: commit `2770fa0c2cfc54ccda543a8323575608fa790ad0`

## Required correction

The B4 classification correction is accepted in principle: any legacy ReportCard with a non-null `unpublishReason` is B4, regardless of whether its legacy status is published, sent, draft, or generated. Its latest valid snapshot must be backfilled as a draft revision only. Do not create a released revision, released pointer, release metadata, or fabricated release history.

One reconciliation edge case remains:

- A published/sent legacy card with non-null `unpublishReason` must fail reconciliation even if a released revision and `releasedRevisionId` happen to exist.
- Reconciliation must enforce the approved B4 rule, not merely check whether the pointer references a revision whose status is `released`.
- Keep B3 draft records inventoried for remediation; they need not fail reconciliation solely because they have no snapshot.
- Published/sent B3, invalid-snapshot, and B4 records must fail reconciliation until safely remediated.

## Required implementation and tests

1. Update the reconciliation query/check so a published/sent B4 record is unresolved regardless of any existing released pointer.
2. Add a regression test that creates a published/sent card with a non-null `unpublishReason` and an otherwise valid released revision/pointer, then proves reconciliation fails.
3. Retain tests proving published/sent B4 records are backfilled as drafts with no released pointer or release stamps.
4. Ensure documentation describes this fail-closed rule and does not imply an existing pointer overrides B4 classification.
5. Run the focused PostgreSQL backfill DB tests and report the exact command and result. Do not claim success if tests were not run.

## Scope and workflow

- Work only on `feature/report-cards-r2.2`.
- This is the final correction for Piece 2; do not start Piece 3 yet.
- Do not open a PR, merge, rebase, or update the branch from `refactor/modules` as part of this correction.
- Commit the correction on this same branch and report the commit SHA, changed files, and test output.
