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

Responses use the standard envelope. Data: claim `{cardId, revisionId}`; approve adds `selfApproval`; return adds `invalidated`; reassign `{cardId, revisionId, from, to}`. Errors keep the existing codes: 400 `VALIDATION_ERROR` / `REPORT_CARD_REASON_REQUIRED`; 401/403 from middleware; 403 `FORBIDDEN` (scope, explicit-grant, claimer or separation rule); 409 `REPORT_CARD_WRONG_STATE`, `REPORT_CARD_NOTHING_TO_REVIEW` (released or nothing open), `REPORT_CARD_SAME_REVIEWER`; 422 `REPORT_CARD_REVIEWER_INELIGIBLE`.

DTOs (`dtos/report-card.dto.ts`, zod, strict): ids are UUIDs; `reason` is trimmed, 1 to 500 characters (`REVIEW_REASON_MAX`); claim and approve take an empty body; any extra field, including role, permission, scope or access claims, is a 400.

Routes were added only for the review actions needed to exercise and prove the issue's rules over HTTP (claim, approve, return) plus the two required ones. **Submit, recall, correct and clarify are not exposed over HTTP**; they remain service methods. That is a deliberate scope limit for owner review (see Findings).

## Authorization flow

1. `authenticate`, `requireTenant`, `requirePermission(key)`: the verified session's `Access` is loaded per request from the tenant schema (never from the request). Key present at any scope passes this coarse guard only.
2. The controller passes the actor (`req.auth.userId`) and `getAccess(req)` to the use case. Nothing about the actor comes from the body.
3. The lifecycle service decides, inside its transaction: `mayReview` (STAFF persona, permission held, scope exactly ALL) for claim, approve, return and return-approved; `mayManageReviews` (STAFF persona, `report_cards.review_manage` listed on a role at ALL, `Access.explicitScopeOf`) for reassign. BRANCH, ASSIGNED and OWN grants and a School Admin's blanket access never satisfy reassignment. Approve and return from review also need the effective assignee; strict separation applies as before.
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

**CI: NOT RUN.** The workflow triggers only on pushes to `main` and `refactor/modules` and on pull requests, with no manual trigger, and no PR may be opened. Prisma generate and validate: not run, blocked (HTTP 403), not needed (no schema change). Nothing was run against a live tenant. The R0.2 fail-closed tenant migration gate is unproven and remains a hard production prerequisite.

## Findings

1. **Fixed: persona was not part of review authority.** The HTTP tests showed a GUARDIAN-persona account that had been given `report_cards.review` passed the route guard and was stopped only by the card's state. `mayReview` and `mayManageReviews` now require `persona === "STAFF"`; regression test added. (The registry already marks both keys STAFF-only; this is defence in depth against stored data.)
2. **Open, owner decision: submit, recall, correct and clarify have no HTTP routes.** The issue named only return-stale-approved and reassign, and the use-case checks the original plan listed for those four (generate permission and class scope) were therefore not needed here. A later piece or an explicit instruction must add them.
3. The coarse route guard admits any scope of the key; the service enforces ALL. This is intentional (one policy, in the domain) and tested.
4. `AccessService` caches 15 s; reassignment invalidates the target's entry before loading, so a revoked grant or suspension takes effect on the next request. The actor's own Access may still be up to 15 s stale, as for every route.
5. Release and publication are unchanged (Piece 4): the legacy `/publish` route still refuses an approved revision.
