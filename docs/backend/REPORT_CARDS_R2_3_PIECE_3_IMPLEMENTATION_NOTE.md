# Report Cards R2.3 Piece 3: HTTP routes, DTOs and target-access resolution

Scope: GitHub issue #126 (authorised in its comment). Branch `feature/report-cards-r2.3`, fast-forwarded to `57b76d9` (the merge of `554f545` into `feature/report-cards`) before starting: `554f545` was a strict ancestor, so no merge commit, no rebase, no force-push. The eventual PR targets `feature/report-cards`. No Piece 4 work, no UI, no schema change, no migration.

## Endpoints (all under `/report-cards`, school realm, staff only)

| Method and path | Route guard | Body | What it does |
|---|---|---|---|
| `POST /:id/review/claim` | `report_cards.review` | `{}` | submitted -> under_review, by the caller |
| `POST /:id/review/approve` | `report_cards.review` | `{}` | under_review -> approved, by the effective assignee only |
| `POST /:id/review/return` | `report_cards.review` | `{ reason }` | submitted or under_review -> returned (under review: effective assignee only) |
| `POST /:id/review/return-approved` | `report_cards.review` | `{ reason }` | approved, not released -> returned. Approval cancelled by an appended `invalidate`; revision kept as history; correction is revision N+1 through the normal lifecycle |
| `POST /:id/review/reassign` | `report_cards.review_manage` | `{ reviewerUserId, reason }` | under_review only. Appends `reassign` plus a paired `claim` for the new reviewer; original claim untouched |
| `POST /:id/review/submit` | none (visibility, then generate, in the use case) | `{}` | draft -> submitted. The caller becomes the submitter (`submittedById`); content is frozen and hashed |
| `POST /:id/review/correct` | none (as submit) | `{}` | returned, nothing open -> revision N+1 (origin `correction`, based on the returned one) as a draft |
| `POST /:id/review/recall` | none (as submit) | `{}` | submitted -> draft, by the submitter only, only while unclaimed |
| `POST /:id/review/clarify` | `report_cards.review` or `report_cards.generate` | `{ message }` | a message on the review record while submitted or under review; no status change |
| `GET /:id/review/clarifications` | `report_cards.review` or `report_cards.generate` | none | the messages of the card across its revisions, oldest first |

Responses use the standard envelope. Data: claim `{cardId, revisionId}`; approve adds `selfApproval`; return adds `invalidated`; reassign `{cardId, revisionId, from, to}`. Errors keep the existing codes: 400 `VALIDATION_ERROR` / `REPORT_CARD_REASON_REQUIRED`; 401/403 from middleware; 403 `FORBIDDEN` (scope, explicit-grant, claimer or separation rule); 409 `REPORT_CARD_WRONG_STATE`, `REPORT_CARD_NOTHING_TO_REVIEW` (released or nothing open), `REPORT_CARD_SAME_REVIEWER`; 422 `REPORT_CARD_REVIEWER_INELIGIBLE`.

DTOs (`dtos/report-card.dto.ts`, zod, strict): ids are UUIDs; `reason` is trimmed, 1 to 500 characters (`REVIEW_REASON_MAX`); claim and approve take an empty body; any extra field, including role, permission, scope or access claims, is a 400.

Submit, correct, recall and clarify, and the clarification read path, were added by the owner-approved scope extension (see "Scope extension" below).

## Scope extension: submit, correct, recall, clarify, clarification read path

Data: submit `{cardId, revisionId, revisionNumber, contentHash}`; correct `{cardId, revisionId, revisionNumber, basedOnRevisionId}`; recall `{cardId, revisionId}`; clarify `{cardId, revisionId, actionId}` (no message echoed); read `{cardId, clarifications: [{id, revisionId, revisionNumber, authorId, message, createdAt}]}`. `message` is trimmed, 1 to 2000 characters (`CLARIFICATION_MAX_LENGTH`), strict DTO. Submit, correct and recall take an empty body.

Authorization, always server-side from the verified session. After authentication and tenant resolution (401 / 403 cross-tenant / 404 unknown school, unchanged):

1. **submit, correct, recall** have no route permission guard, so that the order is exactly 404, then 403, then 409:
   1. Visibility: the card must be visible under the caller's `report_cards.view` scope, else 404. A caller with no view scope sees nothing, so existing and unknown cards both give the same 404. Families and students only ever see released cards of their own, so an unreleased card is 404 for them too.
   2. Then 403: a non-STAFF account, a caller without `report_cards.generate`, or a caller who may not work on that class (`generate` at ALL, or ASSIGNED as the class teacher; BRANCH and OWN never qualify) is refused.
   3. Then the lifecycle service decides state (409), content (409 `REPORT_CARD_EMPTY`) and, for recall, that the caller is the submitter (403 `notSubmitter`; under review is 409 `REPORT_CARD_ALREADY_CLAIMED`).
2. **correct** is open to anyone who passes step 1, not only the original submitter (approved decision). Strict separation is still enforced at claim and approve against whoever resubmits.
3. **clarify** and **clarifications** keep a coarse route guard (`report_cards.review` or `report_cards.generate`). The use case then allows an explicit ALL-scope reviewer, or the submitter of the open revision (the read path: an account that submitted any revision of the card). The lifecycle service decides this BEFORE it says anything about the card, so a caller who may not write gets the same 403 for an unknown card, a draft and a submitted card, and the read path answers 403 whether or not the card exists.

**Review needs an explicit grant (owner review, PD-1).** `report_cards.review` is satisfied only by a role that lists it at ALL scope (`Access.explicitScopeOf`), exactly like `review_manage`. A School Admin's blanket access (`grantsAll`) satisfies neither. The Principal template holds both; a School Admin or any custom role gets review only if it is granted explicitly (for example with `report-cards:review-rollout --grant`). The same rule applies to reassignment targets (a blanket-access account is ineligible, 422) and to clarify. The rollout report now shows `review: implicit_not_authorised | explicit` for every full-access role. PD-1 itself is not redefined: it already said Principal by default and other roles only by grant.

A teacher of another class sees 404 (outside their view scope); 403 applies to someone who can view the card but holds no generate grant or may not work on its class (for example view ALL with generate ASSIGNED).

Files for the extension: `usecases/review-actions.usecases.ts` (`SubmitReviewUseCase`, `CorrectReviewUseCase`, `RecallReviewUseCase`, `ClarifyReviewUseCase`, `ListClarificationsUseCase`), controller, routes, container, `ClarifyReviewDto`, repository `clarificationsOf` and `hasSubmitted`, and `tests/report-cards/review-lifecycle-routes.http.db.test.ts`. No schema or permission-key change.


## Authorization flow

1. `authenticate`, `requireTenant`, `requirePermission(key)`: the verified session's `Access` is loaded per request from the tenant schema (never from the request). Key present at any scope passes this coarse guard only.
2. The controller passes the actor (`req.auth.userId`) and `getAccess(req)` to the use case. Nothing about the actor comes from the body.
3. The lifecycle service decides, inside its transaction: `mayReview` (STAFF persona, permission listed explicitly on a role at ALL scope; blanket access does not count) for claim, approve, return and return-approved; `mayManageReviews` (STAFF persona, `report_cards.review_manage` listed on a role at ALL, `Access.explicitScopeOf`) for reassign. BRANCH, ASSIGNED and OWN grants and a School Admin's blanket access never satisfy reassignment. Approve and return from review also need the effective assignee; strict separation applies as before.
4. Reassign resolves the target on the server: authorise the actor first (so a refused caller cannot probe which accounts exist), look the account up as the STAFF membership of this school's tenant schema, require it active, invalidate any cached Access for that membership and load it fresh with `AccessService.load` (the same path a session uses). The service then requires: verified account, STAFF persona, review permission at ALL, not the current reviewer, not the submitter under strict separation. A missing, inactive, non-staff, cross-tenant or unverifiable account is `REPORT_CARD_REVIEWER_INELIGIBLE` (422) and writes nothing.

## Changed files

- `src/modules/report-cards/usecases/review-actions.usecases.ts` (new): the five use cases.
- `controllers/report-card.controller.ts`, `routes/report-card.routes.ts`, `report-cards.container.ts`: wiring.
- `dtos/report-card.dto.ts`, `domain/report-card.policy.ts` (`REVIEW_REASON_MAX`): DTOs.
- `repositories/report-card-revisions.repository.ts`: `staffMembershipOf`.
- `services/report-card-lifecycle.service.ts`: `returnForCorrection` takes an optional `from` list so each route accepts only its own states.
- `domain/review-policy.ts`: review and review management now also require a STAFF persona (finding 1 below).
- Tests: `tests/report-cards/review-routes.http.db.test.ts` (new, 28 tests), `review-permissions.test.ts` (persona regression).
- Docs: this note, the roadmap row in the readiness inventory.

## Tests

`review-routes.http.db.test.ts` runs the real middleware stack over a real socket against a real tenant schema (public school row in the disposable test database): authentication, unknown school, another school's token, permission guard (viewer, no permission, family), BRANCH, ASSIGNED and OWN review grants and a BRANCH manage grant (403, nothing written) and as targets (422), DTO validation (missing, blank, wrong type, over-length, extra and forged fields), the normal claim and approve path, stale return (history kept, invalidate appended, no open revision, correction is revision 2 and completes the lifecycle, reason mandatory, wrong states, released card refused, two concurrent returns: one 200 one 409 one invalidate, returned revision cannot be released by the release route), reassignment (Principal, original claim preserved, review alone refused, School Admin blanket access refused but allowed with the key listed on a role and still able to review, no account probing), targets (unknown, suspended, non-staff, no permission, view-only, no permissions, revoked or suspended after a prior success, same reviewer, strict-separation submitter), former assignee refused on approve and return, only the effective assignee succeeds, wrong states, concurrency (approve versus reassign, two managers), audit (one event per success, none per refusal, event contents) and family isolation.

The service-level atomicity tests from Piece 1b still prove rollback when the audit write fails; the HTTP tests prove one audit row per success and none per refusal using the real audit outbox.

## Evidence (local, real PostgreSQL 16 and Redis, `TZ=UTC`; developer-reported, not CI)

| Check | Result |
|---|---|
| `review-routes.http.db.test.ts` | 28 tests, 28 pass |
| review lifecycle, policy, permissions, rollout, existing report-card HTTP and the new HTTP file | 132 tests, 132 pass |
| Full API suite `npm test` | 2557 tests, 544 suites, 2557 pass, 0 fail, 0 cancelled, 0 skipped, 197.8 s |
| `npx tsc --noEmit -p .` | exit 0 (covers `src`; the test files are executed by `tsx`) |
| `npm run check:db-budget` | exit 0, committed 448, headroom 24 |


Final tree after the owner-review revision, local: focused review set (lifecycle-routes HTTP, review-routes HTTP, lifecycle, policy, permissions, rollout) 153 of 153 pass; full suite 2600 tests, 554 suites, 2600 pass, 0 fail, 0 cancelled, 0 skipped (221.2 s); `tsc` exit 0; `check:db-budget` exit 0 (448, headroom 24). These supersede the table above.

**CI: NOT RUN.** The workflow triggers only on pushes to `main` and `refactor/modules` and on pull requests, with no manual trigger, and no PR may be opened. Prisma generate and validate: not run, blocked (HTTP 403), not needed (no schema change). Nothing was run against a live tenant. The R0.2 fail-closed tenant migration gate is unproven and remains a hard production prerequisite.

## Revision after owner review (two findings, plus self-review)

1. **School Admin blanket access granted review** (fixed). `mayReview` and the reassignment-target check now use `explicitScopeOf`. Tests: policy (blanket refused, explicit ALL on another role accepted, BRANCH refused), service (claim, clarify and return refused with nothing written; allowed once review is listed), HTTP (every review route 403 for a School Admin, the same person with review on another role works and is a valid target, a blanket-access target is 422), rollout report values. Existing tests that assumed the old behaviour were changed, not removed.
2. **404, 403, 409 order was not enforced for submit, correct and recall** (fixed). The generate route guard ran first. The guard is removed from those three routes (`loadAccess` only) and the use case resolves visibility first. HTTP tests: no-generate caller on visible cards of every state is 403, on unknown ids 404; no-view caller 404 for existing and unknown alike with an identical message; generator outside their view scope 404 in every state; family and student 404; 409 only after both checks; tenant isolation unchanged.
3. **Found in self-review (fixed):** `clarify` ran its state checks before its authorization, so any generator or reviewer-without-ALL could tell an unknown card (404) from a draft (409) from a submitted one by probing. Authorization now comes first (service test and HTTP test added).

## Findings

1. **Fixed: persona was not part of review authority.** The HTTP tests showed a GUARDIAN-persona account that had been given `report_cards.review` passed the route guard and was stopped only by the card's state. `mayReview` and `mayManageReviews` now require `persona === "STAFF"`; regression test added. (The registry already marks both keys STAFF-only; this is defence in depth against stored data.)
2. **Closed by the approved scope extension:** submit, correct, recall and clarify now have routes, plus a clarification read path (see above).
3. The coarse route guard admits any scope of the key; the service enforces ALL. This is intentional (one policy, in the domain) and tested.
4. `AccessService` caches 15 s; reassignment invalidates the target's entry before loading, so a revoked grant or suspension takes effect on the next request. The actor's own Access may still be up to 15 s stale, as for every route.
5. Release and publication are unchanged (Piece 4): the legacy `/publish` route still refuses an approved revision.
