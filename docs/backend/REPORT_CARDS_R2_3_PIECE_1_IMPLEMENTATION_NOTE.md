# R2.3 Piece 1: Report-level review lifecycle

Commit `a9fdf77` on `feature/report-cards-r2.3`. Decisions implemented: G1 (option B), PD-1 (one stage), PD-4 (default allow and flag, school-enforceable), G2 (recall), G3 (clarification). No route, permission, role template, release or read-model change: those are pieces 2 to 5.

## What changed

| Area | Change |
|---|---|
| Migration `20261217090000_report_card_returned_is_history` | `returned` leaves the open set (one-open-revision index and pointer check) and has no way out (`returned -> draft` removed). `submitted -> draft` (recall) may clear `contentHash`. Clears an `openRevisionId` that names a returned revision (no row in any school today). Changes no revision, action or release row. SQL only: `tenant.prisma` and the generated client are untouched |
| Domain | `TRANSITIONS.returned = []`, `OPEN_STATUSES` without returned. New `domain/review-policy.ts` (pure): claimer, effective approvals, separation rule, clarification bounds, the setting definition |
| Lifecycle service | New methods `submit`, `claim`, `approve`, `returnForCorrection`, `correct`, `recall`, `clarify`. Each runs in one tenant transaction, locks the card row first, reads the status after the lock, moves with a compare-and-set, and appends its `ReportCardAction` and audit event in the same transaction |
| Setting (PD-4) | `report_cards.strict_separation`, boolean, default off, registered in the existing school-preferences engine (`PUT /preferences`, `school_settings.manage`, audited with old and new value). No schema change was needed |
| Repository | `actionsOf(revisionId)`, `refersToActionId` on appended actions, `submittedById/At` and `approvedById/At` on `RevisionRow` |
| R2.2 code and tests that encoded "returned reopens" | Backfill reconcile open-status list, and the `revision-lifecycle`, `revision-integrity` and `migration` tests, updated |

## Rules as built

- **submit**: draft with generated content only; stamps `contentHash` and `submittedBy/At`; the revision is frozen from that update on (the database refuses edits).
- **claim**: `submitted -> under_review`; needs `report_cards.review`; refused for the submitter when strict separation is on.
- **approve**: `under_review -> approved`; only the reviewer who claimed it; strict separation re-checked at approval; **never releases** (no release row, no pointer to released). A self-approval (default policy) is recorded in the audit event as `separationOfDuties: self_approval` and is derivable from the record (`submittedById = approvedById`).
- **return**: from `submitted` (any reviewer) or `under_review` (the claimer); reason required; appends an `invalidate` action naming each effective approval (none exist in the single-stage model, the code handles them); the revision stays `returned` with its content and hash; the card's open pointer is cleared.
- **correct**: only when the latest revision is `returned` and nothing is open; creates revision n+1 (origin `correction`, `basedOnRevisionId` = the returned revision), copying its content as a draft. The returned revision is byte-for-byte unchanged.
- **recall**: the submitter only, only while `submitted` (unclaimed); returns to an editable draft with the hash cleared. After a claim it is refused (`REPORT_CARD_ALREADY_CLAIMED`).
- **clarify**: message on a `submitted` or `under_review` revision, stored in the action's `reason`; reviewers and the submitter may write; no status change; staff only (families read only released data).

## Evidence (local, real PostgreSQL 16, `TZ=UTC`)

| Check | Result |
|---|---|
| `review-lifecycle.db.test.ts` | 19 tests, 19 pass: freeze and hash, eligibility, claimer-only approve, approval is not a release, invalid transitions leave no partial write, return needs a reason, frozen returned revision and correction n+1, invalidate append-only, recall rules, claim-versus-recall race (20 rounds, exactly one winner each), SoD default and strict (including a setting turned on mid-review), clarification, audit-failure rollback for all six actions, family cannot read a non-released card in any review state |
| `review-policy.test.ts` | 5 tests, 5 pass |
| Updated `revision-integrity`, `migration`, `backfill`, `revision-lifecycle` tests | 57 pass in the targeted run, and green in the full suite |
| Full API suite `npm test` | 2469 tests, 528 suites, 2469 pass, 0 fail, 0 cancelled, 0 skipped, 182.6 s |
| `npx tsc --noEmit -p .` | exit 0 |
| `npm run check:db-budget` | exit 0, committed 448, headroom 24 |

Local only. **CI: not run** (no PR). **Prisma generate and validate: not run, still blocked here by the HTTP 403; not needed by this piece because no `tenant.prisma` change was made.** Migration drift is unverified. The new migration is exercised only by applying every tenant migration to a throwaway schema in the tests; nothing was run against a live tenant.

## Limitations and findings for review

1. **(Resolved by piece 1b, commit `3a0aa2e`; see below.) Approved but stale.** An approved revision whose class sources change afterwards is blocked at release as stale, and there is no approved-to-return path (the database guard and the approved decisions allow only `approved -> released or replaced`). It would need a decision, for example allowing the reviewer to return an approved, unreleased revision. Reported, not changed. Natural place: piece 4.
2. **(Resolved by piece 1b; see below.) Claimer only.** Only the reviewer who claimed a revision can approve it or return it from `under_review`. If that reviewer is unavailable there is no reassignment. Another decision candidate; nothing was invented.
3. **"Preparer" is the submitter** (`submittedById`), as in the PD-4 wording for strict separation. The user who generated or edited the draft is not constrained.
4. **Strict separation covers claim and approve now.** The release check is added with the release work in piece 4, as the decision record requires.
5. **Permission key and scope are piece 2.** The service checks `report_cards.review` through `Access.can`, which denies when the key is not granted, so the review methods are unusable by any role until piece 2 adds the key. Submit, recall, correct and the submitter's clarification rely on the caller (piece 3 use cases) to check `report_cards.generate` and class scope, as the existing generate and remark use cases do.
6. The direct draft-to-released path still exists. It is removed in piece 4.
7. The R2.2 migration `20261213090000` remains in the history and is reversed by `20261217090000`. No live school has applied either; R0.2 remains the hard rollout gate for both.

---

# Piece 1b: stale-approved return and controlled reviewer reassignment

Commit `3a0aa2e` on `feature/report-cards-r2.3`. Implements future decisions A and B (decision record sections 13 and 14). Limitations 1 and 2 above are closed. No routes, role grants or release changes: pieces 2 to 5.

## What changed

| Area | Change |
|---|---|
| Migration `20261217100000_report_card_approved_return_and_reassign` | Revision guard allows `approved -> returned`. Action check allows `reassign`. A reassign must name the claim it replaces. Trigger rules: invalidate names an approve of the same revision; reassign names a claim of the same revision; a paired claim names a reassign of the same revision; reassign and paired claim only while `under_review`. Partial unique indexes allow one reassign per claim and one paired claim per reassign. Re-runnable. Changes no row. SQL only |
| Domain | `approved -> returned` in `TRANSITIONS`. `review-policy.ts`: `REVIEW_MANAGE_PERMISSION` (`report_cards.review_manage`), `effectiveClaim`, `assignmentHistory`, `mayReviewIn` (corrected in the piece 2 scope correction below: replaced by `mayReview`, ALL scope only), `reviewerIneligibleReason`, `assertMayManageReviews`. Errors `REPORT_CARD_REVIEWER_INELIGIBLE` (422), `REPORT_CARD_SAME_REVIEWER` (409) |
| `returnForCorrection` | Now also accepts `approved`. Any holder of the review permission may return an approved revision (the claimer rule applies only to `under_review`). It appends `invalidate` for each effective approval and a `return`, keeps the approval stamps, content and hash as history, clears the open pointer, and the audit event carries `fromStatus`. A mandatory reason. Released revisions are refused (`REPORT_CARD_NOTHING_TO_REVIEW`). Correction is the existing `correct()`: revision N+1, origin `correction`, based on the returned revision |
| `reassign` | Needs `report_cards.review_manage` (never inferred from `report_cards.review`), a reason, a revision `under_review`, a target different from the current reviewer, and an eligible target: staff, verified account, review permission at ALL scope (corrected, see below), not the submitter when strict separation is on. Appends a `reassign` action (actor = manager, reason, refers to the replaced claim) and a paired `claim` (actor = new reviewer, refers to the reassign), plus the `reassigned` audit event, all in one transaction. The original claim row is never touched. The effective assignee is the claim no reassign refers to; only that person may approve or return |

## Design constraint: why two linked actions

`ReportCardAction` has no column for a target reviewer and `prisma generate` is blocked (HTTP 403), so no `tenant.prisma` change could be made. The prior reviewer, new reviewer, actor, time and reason are all recorded through the pair and the audit event. If the schema becomes changeable later, a dedicated column is a pure refactor of the read side.

## Evidence (local, real PostgreSQL 16, `TZ=UTC`)

| Check | Result |
|---|---|
| `review-lifecycle.db.test.ts` | 33 tests, 33 pass. New: stale return keeps history and starts N+1; refusals write nothing (no permission, no reason, released); publication gate (approved is refused by the legacy release route, a returned revision cannot be released by route or DB); two simultaneous returns (10 rounds, one winner); reassignment history, repeated reassignment, review-manage required, ineligible targets (no permission, not staff, other branch, ASSIGNED scope, account mismatch, same reviewer, blank reason), strict separation, only while `under_review`, former assignee refused, approve versus reassign (15 rounds), two simultaneous managers, audit-failure rollback for both new actions |
| `revision-integrity.db.test.ts` | 27 pass: approved to returned and no way out, released cannot return, reassign and paired-claim linkage and uniqueness, append-only |
| `review-policy.test.ts` | pure tests for effective claim, history, scope, eligibility |
| Full API suite `npm test` | 2488 tests, 528 suites, 2488 pass, 0 fail, 0 cancelled, 0 skipped, 203.8 s |
| `npx tsc --noEmit -p .` | exit 0 |
| `npm run check:db-budget` | exit 0, committed 448, headroom 24 |

Local only. **CI: not run** (no PR; the workflow does not run for this branch). **Prisma generate and validate: not run, blocked by the HTTP 403; no `tenant.prisma` change.** Migration drift unverified; nothing run against a live tenant. The R0.2 fail-closed tenant migration gate is unproven and remains a hard rollout blocker for all three R2.3 migrations.

## Open items handed to later pieces

1. **Piece 2:** add `report_cards.review` and `report_cards.review_manage` to the permissions registry, role templates and baseline JSON; grant `review_manage` to the Principal only; a grant step and dry-run report for customised roles (`sync:school-roles` skips them). Until then no role can use either method.
2. **Piece 3:** the use case must resolve the target's `Access` (`AccessService.load`) and pass `target: { userId, access }`; HTTP DTOs for return-from-approved and reassign; scope on every mutation.
3. **Piece 4:** release only from `approved`, which also requires the stale check at release; strict separation at release. Today the legacy `/publish` route refuses an approved revision (`revision_locked`), asserted in the tests, so a returned or stale approval cannot reach families.
4. Reassignment of an `approved` revision is deliberately not allowed (decision B: only under review); an approved one is returned instead.

---

# Piece 2: Permissions and role templates

Commit `63f7135` on `feature/report-cards-r2.3`, plus a follow-up (findings 6 to 9 below). Decisions implemented: PD-12 (school-wide review, ALL scope, no Branch Principal default) and G8 (dry-run-first rollout, customised roles preserved, idempotent, auditable, reversible). Piece 1b item 1 of "Open items" is closed except the HTTP side, which is piece 3.

## What changed

| Area | Change |
|---|---|
| Registry (`report-cards.permissions.ts`) | `report_cards.review` and `report_cards.review_manage`: school realm, STAFF only, scope ALL only, sensitive |
| Principal template | Holds both at ALL. No other template holds them. The School Admin template holds everything (`grantsAll`), as for every key. Branch Principal, Teacher, Bursar, Student and Guardian templates are unchanged |
| Existing schools, step 1 | `npm run sync:school-roles` (use `:dry-run` first). It already adds missing grants to roles still made from an editable template and never touches customised or custom roles. Behaviour unchanged. Requires `npm run sync:registries` first (the report shows `blocked_template` otherwise) |
| Existing schools, step 2 (new) | `npm run report-cards:review-rollout`. Default is a report only. It lists, per school and role, each key as `holds`, `via_sync`, `blocked_template`, `needs_opt_in` (customised Principal copy) or `candidate_custom` (a custom role, or a customised copy of another template, that already holds `report_cards.publish`). Other roles, including untouched Branch Principal and teacher copies, are not listed. An opt-in is explicit: `-- --grant <schema>:<roleId>:<key> --reason "..."`; without `--apply` it is only previewed, with `--apply` it is committed per school. `--revoke` reverses one named grant |
| Rollout module | `report-cards/migration/review-permission-rollout.ts`. Grants are always scope ALL, only for the two keys, refused for unknown roles or keys, locked roles, non-staff roles and roles that already hold everything. A grant or revoke that changes something writes one `AuditOutbox` event in the same transaction (`report_cards.review_permission_granted` or `_revoked`: role, key, wasCustomised, reason). A repeat is a no-op and writes nothing. A refused grant or revoke makes the command exit 1; the other named roles are still processed. Revoking from an untouched editable role marks it customised so the sync does not put the permission back |
| Migrations | None. No SQL, no `tenant.prisma` change. Role grants are data, changed only by the two commands above |
| Baseline | `role-templates.baseline.json` is the historical pre-events snapshot and is not edited. The two new Principal grants are recorded in `laterAdditions` in `events.test.ts` |
| Server-side enforcement | Unchanged and default-deny: `Access.can` is false unless the role holds the key; the review service already calls it; the routes in piece 3 add the use-case checks |

## Evidence (local, real PostgreSQL 16, `TZ=UTC`)

| Check | Result |
|---|---|
| `review-permissions.test.ts` | pure: registry shape, default templates (only Principal and School Admin), default-deny, review does not imply manage, scope, rollout planner, refusals |
| `review-rollout.db.test.ts` | 14 tests on a real school schema: sync dry run writes nothing; sync real run grants only the untouched Principal and is idempotent; report; preview; opt-in with audit; idempotent repeat; custom role and named customised Branch Principal; refusals; reason required; atomic with its audit event and on audit failure; revoke, idempotent, sync does not re-add; Access from the stored grants |
| Full API suite `npm test` | 2521 tests, 533 suites, 2521 pass, 0 fail, 0 cancelled, 0 skipped, 198.3 s |
| `npx tsc --noEmit -p .` | exit 0 |
| `npm run check:db-budget` | exit 0, committed 448, headroom 24 |
| Script smoke run | report-only against the disposable test database; `--apply` without `--reason` refused |

Local only. **CI: not run.** **Prisma generate and validate: not run, blocked (HTTP 403); not needed, no schema change.** Nothing was run against a live tenant. The R0.2 fail-closed tenant migration gate is unproven and remains a hard rollout blocker.

## Permission rollout report (what a school would see)

For the disposable test school: the untouched Principal copy gains both keys through step 1; a customised Principal copy is `needs_opt_in`; a custom or customised role that publishes is `candidate_custom`; nothing else is listed. The real report must be produced per live school by running the report command, which is a rollout step and was not run against any live tenant.

## Findings and unresolved items

1. The School Admin holds both keys implicitly (`grantsAll`). That is how every key works for that locked role; "Principal only by default" is read as "among the editable default roles".
2. A customised Principal copy that lacks the keys cannot review or reassign until someone runs the opt-in. This is the approved G8 behaviour; the report is how those schools are found.
3. `candidate_custom` is a heuristic (a custom or customised role that already publishes report cards). It is only a hint; nothing is granted from it.
4. The opt-in command is operator-run. A school can also grant the keys itself through the existing role editor (`PUT /roles/:id`, needs `roles.manage`, and the editor must hold the key).
5. Piece 3 still has to resolve the target `Access` for reassignment, and add the HTTP routes and DTOs.
6. Revoking a key from an untouched editable role marks it customised, so that role stops receiving every later template addition, not only this key.
7. A revoke issued before the sync changes nothing (`not_held`), and the sync then grants the key. To withhold it, run the sync first and revoke afterwards.
8. The review policy from piece 1 would honour a stored `BRANCH`-scoped review grant, and `claim`/`approve`/`return` check only that the key is held. The registry offers ALL only, so the role editor cannot create such a grant. **Resolved by the scope correction below (`caf6536`).**
9. Follow-up verification after `63f7135` (candidate listing for customised non-Principal publishers, non-zero exit on refusal): the two pure review test files pass (28 of 28), and the sync and rollout module were exercised on a throwaway PostgreSQL built from all 51 tenant migrations. The full suite, the rollout DB test file, `tsc` and `check:db-budget` were **not** re-run for this change (package installs unavailable), so the figures above are those recorded for `63f7135`.

## Review round: audit of Piece 2 (`63f7135`, `3d74f7c`) and one further fix

An independent audit of the Piece 2 commits against the nine requirements and decisions PD-1, PD-12 and G8 confirmed: both keys registered once (school realm, STAFF only, ALL only, sensitive); Principal holds both at ALL; Branch Principal, Teacher, Bursar, Student and Guardian hold neither; a role is changed only when named; the `AuditOutbox` event is valid for the relay (`actorType: "system"` is a real `ActorType`, payload fields match `AuditLog`); grant plus audit event are one transaction; a dry run writes nothing; the script is report-only by default and refuses `--apply` without `--reason`; no SQL file and no `*.prisma` change (no migration). It found one more defect:

10. **Fixed: an opt-in grant did not mark a diverging role customised.** The roles module marks an editable role `isCustomized` on every administrator permission edit, and the rollout's own revoke did too, but the grant did not. Granting a key that the role's template does not hold left the role uncustomised, so `sync:school-roles --prune` would quietly strip the opt-in. `grantDivergesFromTemplate` now marks an editable role customised unless its template already holds the key at ALL (then the role converges and stays on the sync path); with no template information it assumes divergence. The script passes the templates; the audit event records `nowCustomised`. Tests: 1 pure and 1 real-database (a diverging grant survives a `--prune` sync, an aligned Principal grant stays uncustomised); both fail on the code without the fix.

Evidence (this round, local, real PostgreSQL 16 and Redis 7): `review-permissions.test.ts` and `review-rollout.db.test.ts` 36/36; `tsc --noEmit` clean. The wider run is recorded in the hand-over message. Not re-run by this round: the full API suite, `check:db-budget`, CI. Findings 1-9 above stand; finding 8 (the policy honours a stored `BRANCH` grant, contrary to PD-12) was resolved afterwards by the scope correction below.

---

# Piece 2 scope correction: review is strictly ALL scope

Finding closed: the Piece 1b policy let a BRANCH-scoped review grant act on classes in its own branch, which contradicts PD-12 (review is school-wide). Worse, `assertMayReview` and `assertMayManageReviews` only checked `Access.can`, which is true for a grant at any scope, so a BRANCH, ASSIGNED or OWN grant of `report_cards.review` could still claim, approve and return, and the same for `report_cards.review_manage`. The registry only offers ALL, but stored role data is not trusted.

## Change

| Area | Change |
|---|---|
| `review-policy.ts` | `mayReviewIn(access, branchId)` removed. `mayReview(access)` and `mayManageReviews(access)` are true only when the grant exists and `scopeOf(key) === "ALL"`. `assertMayReview` and `assertMayManageReviews` use them, so claim, approve, return (including the stale-approved return) and reassign refuse any other scope with `FORBIDDEN`. `reviewerIneligibleReason` no longer takes a branch; a target without ALL scope is ineligible (`REPORT_CARD_REVIEWER_INELIGIBLE`, "must be ALL scope") |
| Service and repository | `reassign` no longer looks up the class branch; the unused `classBranchOf` is removed |
| Rollout | No change needed: the opt-in tool already grants only at ALL |

## Tests added or changed

- `review-policy.test.ts`: `mayReview` and `mayManageReviews` are false for BRANCH, ASSIGNED and OWN, even for the person's own branch; eligibility refuses a non-ALL target.
- `review-permissions.test.ts`: a person holding the key at BRANCH, ASSIGNED or OWN has `can() === true` yet both guards refuse.
- `review-lifecycle.db.test.ts`: new regression test that BRANCH, ASSIGNED and OWN grants cannot claim, approve, return, return a stale approved revision, or reassign, and cannot be a reassignment target, with nothing written; ALL-scope reviewers can. The old "BRANCH covering this class is eligible" case now expects refusal, and an OWN case was added.

## Final evidence (local, real PostgreSQL 16, `TZ=UTC`)

| Check | Result |
|---|---|
| `review-lifecycle.db.test.ts`, `review-policy.test.ts`, `review-permissions.test.ts`, `review-rollout.db.test.ts` | 75 tests, 75 pass |
| Full API suite `npm test` | 2522 tests, 533 suites, 2522 pass, 0 fail, 0 cancelled, 0 skipped, 198.2 s |
| `npx tsc --noEmit -p .` | exit 0 |
| `npm run check:db-budget` | exit 0, committed 448, headroom 24 |

Local only. **CI: not run** (no PR; the workflow does not run for this branch). **Prisma generate and validate: not run, blocked by the HTTP 403; not needed, no schema change.** Migration drift unverified; nothing run against a live tenant. The R0.2 fail-closed tenant migration gate is unproven and remains a hard rollout blocker.

## Unresolved limitations

1. A customised Principal copy lacking the keys cannot review or reassign until the explicit opt-in is run (approved G8 behaviour).
2. `candidate_custom` in the rollout report is only a hint.
3. The opt-in tool is operator-run per school; no school-admin UI (out of R2.3 scope).
4. Piece 3 must still resolve the reassignment target `Access` and add routes and DTOs; the BRANCH allowance must not be reintroduced there.
5. The rollout report has not been produced for any live school.

## Integration of the remote Piece 2 fixes (merge)

The remote branch carried two Piece 2 fix commits (`3d74f7c`, `2175445`) made while the scope correction (`caf6536`) was in progress, so the branches diverged. They were merged (no rebase, no force-push). Conflicts: one import line in `review-permissions.test.ts` (kept both: `grantDivergesFromTemplate` and `mayReview`/`mayManageReviews`) and this note (kept both histories). The combined code was inspected: the two sets of changes touch different parts (rollout module and script versus review policy and lifecycle) and do not interact.

Evidence on the merged tree (local, real PostgreSQL 16, `TZ=UTC`), which supersedes the earlier run figures above, including the "not re-run" caveat in finding 9:

| Check | Result |
|---|---|
| Review lifecycle, policy, permissions and rollout test files | 78 tests, 78 pass |
| Full API suite `npm test` | 2525 tests, 533 suites, 2525 pass, 0 fail, 0 cancelled, 0 skipped, 204.3 s |
| `npx tsc --noEmit -p .` | exit 0 |
| `npm run check:db-budget` | exit 0, committed 448, headroom 24 |

CI not run (no PR). Prisma generate and validate blocked (HTTP 403) and not needed (no schema change). Nothing run against a live tenant. R0.2 gate still unproven.

Integration path, as confirmed: each approved Report Cards task merges into `feature/report-cards`; when all are approved, `feature/report-cards` merges into `refactor/modules`. Nothing here targets `refactor/modules` or `main`.

---

# Review of the combined branch: two authorization fixes and a clearer rollout report

## Findings and fixes

1. **School Admin satisfied review management implicitly.** `mayManageReviews` used `Access.can`, which is true for any key on a `grantsAll` role, so the School Admin could reassign without the permission ever being granted. Decision B allows only the Principal or a user with an explicitly granted `report_cards.review_manage`. Fix: `Access.explicitScopeOf(key)` (new, in `foundation/access.service.ts`) returns the scope a person's roles list for a key, ignoring blanket access; `mayManageReviews` is true only when that is `ALL`. The Principal template lists the key, so the Principal qualifies; a School Admin qualifies only through an extra role that lists it. `Access.can` is unchanged, so nothing else a School Admin can do is affected (the regression test confirms the admin still generates report cards). Review itself (`mayReview`) is unchanged: blanket access still counts for claim, approve and return, which decision B did not restrict.
2. **Clarification used the broad review check.** `clarify` allowed anyone for whom `can("report_cards.review")` was true, so a BRANCH, ASSIGNED or OWN review grant could write on a review. Fix: it uses `mayReview` (ALL scope). The submitter's permitted access is unchanged.
3. **Rollout report hid all-access roles.** `allAccessRoles` was a bare count. It is now a list, one entry per full-access role: `review` is `implicit` or `explicit`, `reviewManage` is `implicit_not_authorised` or `explicit`. The script prints a line per role and says such a role cannot reassign until the permission is listed on a role. The opt-in command still refuses full-access roles (`holds_everything`); to authorise a School Admin, grant `report_cards.review_manage` on a separate role they also hold.

## Tests added or changed

- `review-permissions.test.ts`: School Admin cannot manage but `can()` stays true; an explicit grant on another role of the same person, and the Principal, can; review alone never; BRANCH never; the report lists all-access roles with both states.
- `review-lifecycle.db.test.ts`: School Admin cannot reassign by blanket access and nothing is written; the same person can once the key is listed; the admin still generates. Clarification refused for BRANCH, ASSIGNED and OWN review grants with nothing written; allowed for the submitter (any access) and an ALL-scope reviewer.
- `review-rollout.db.test.ts`: the report shows both all-access roles with `implicit` and `implicit_not_authorised`.
- `review-policy.test.ts` and the test `access()` helper gained `explicitScopeOf`.

## Evidence (local, real PostgreSQL 16, `TZ=UTC`)

| Check | Result |
|---|---|
| Lifecycle, policy, permissions and rollout test files | 81 tests, 81 pass |
| Full API suite `npm test` | 2528 tests, 533 suites, 2528 pass, 0 fail, 0 cancelled, 0 skipped, 217.4 s |
| `npx tsc --noEmit -p .` | exit 0 |
| `npm run check:db-budget` | exit 0, committed 448, headroom 24 |

CI not run (no PR). Prisma generate and validate blocked (HTTP 403), not needed (no schema change). Nothing run against a live tenant. R0.2 gate unproven.

## Unresolved limitations

1. Review (not review management) is still implied for a School Admin by blanket access. If the approved rule should exclude that too, it is a one-line change in `mayReview` plus its tests; it was not requested.
2. Piece 3 must pass the real `Access` (with `explicitScopeOf`) from the use case; any stub used in other tests needs the method.
3. The earlier limitations (customised Principal copies need the opt-in, `candidate_custom` is a hint, no live-school report yet, operator-run opt-in) stand.

> Superseded in part (Piece 3 revision after owner review): review itself, not only review management, now requires an explicit ALL-scope grant listed on a role. A School Admin's blanket access (`grantsAll`) no longer satisfies `mayReview`; see the Piece 3 implementation note. Earlier statements in this note that School Admin holds review implicitly describe the previous behaviour.
