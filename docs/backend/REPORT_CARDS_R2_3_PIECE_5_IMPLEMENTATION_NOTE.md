# Report Cards R2.3 Piece 5: Desk read model and review workspace

Issue #132. Branch `feature/report-cards-r2.3`. Sync merge `773568e` (before `58b377f`, merged `feature/report-cards` `bf9e403`, normal merge, no conflicts, no rebase). Read side only: no workflow mutation, no new state transition, no permission or role-template change, no release change, no UI.

## 1. Routes (all GET, all behind `authenticate`, `requireTenant`, `report_cards.view`)

| Route | Purpose |
|---|---|
| `/report-cards/desk/overview` | Counts, filter options, caller capabilities |
| `/report-cards/desk/queue` | Paginated rows (same filters and scope as the overview) |
| `/report-cards/:id/review/workspace` | One card's review workspace (staff with the explicit ALL review grant) |

Query parameters (strict: unknown keys give 400). Overview and queue: `termId` (default current term), `branchId`, `classId`, `teacherId` (class teacher staff id), `reviewerId` (account id of the effective reviewer). Queue adds `status` (expected, draft, submitted, under_review, returned, approved, ready_for_publication, published), `attention` (one indicator below), `page` (default 1), `limit` (default 25, max 100).

Queue response: `{ data: [...], meta }` with the standard pagination meta. Row: `key` (card id, or `expected:<studentId>`), `cardId` (null when expected), `stage`, `readyForPublication`, `hasReleased`, `student`, `class` (`id, name, branchId`), `revision` (`number, submittedAt` or null), `missingSubjects`, `attention[]`, and, for review holders only, `reviewer {userId, name}`.

Overview response: `term`, `scope`, `counts {total, byStage, readyForPublication, attention}`, `filterOptions {branches, classes, teachers, reviewers?}`, `can {review, reassign, publish}`. Counts ignore `status` and `attention` (they are the breakdown) and honour term, branch, class, teacher and reviewer.

Sort order is stable: class name, student last name, student first name, then card id (or student id for expected rows). Pagination is LIMIT/OFFSET over that order. The total is counted over the filtered set independently of the page window, so an out-of-range page returns no rows and still reports the real total.

## 2. Stage and indicator definitions (exact)

One stage per card, so `byStage` adds up to `total`:
- open revision exists: its status (`draft`, `submitted`, `under_review`, `approved`);
- else the latest revision is `returned`: `returned`;
- else a released revision exists: `published`;
- else (no card, no revision, withdrawn or discarded): `expected`, for a student on the class list (enrolment active or completed) with nothing in progress.

A published card with an amendment or correction in preparation shows the stage of that open revision; `hasReleased` tells that families still see a version.

`ready_for_publication` is a subset of `approved`: an approval that no `invalidate` refers to, sources not stale, no missing required subject. It has its own count and filter and is not an extra stage.

Attention indicators (persisted state or current source check only; no SLA, due date, threshold or "overdue" anywhere):
| Indicator | Derivation |
|---|---|
| `returned_awaiting_correction` | stage returned |
| `submitted_awaiting_claim` | stage submitted |
| `under_review` | stage under_review |
| `stale_source` | open revision whose recorded source fingerprint differs from the class's sources now (same comparison as the card's `stale` flag; revisions with no recorded fingerprint are treated as unknown, not stale) |
| `incomplete_required_content` | open revision whose `missingSubjects` is not empty |
| `approved_awaiting_release` | stage approved with an effective approval |
Indicator counts can overlap (a stale card is also in a stage).

Effective reviewer: the claim action in force on the open revision (the claim no `reassign` action refers to; latest first), exactly the rule in `review-policy.ts`, computed in SQL. A reassigned card belongs to the new reviewer only.

## 3. Access and scope

- STAFF only, through `report_cards.view`: ALL (every class), BRANCH (classes of their branches), ASSIGNED (classes they lead). OWN (families), other personas and callers with no scope get 403 on the Desk routes and 404 on the workspace.
- Counts, rows and filter options all start from the same set of classes the caller may see.
- Every id filter is checked against that set before any data is read. An id outside it answers 404, identical to an id that does not exist, including another school's ids (tenant isolation also holds because every statement runs on the tenant schema).
- BRANCH or ASSIGNED view never grants review or release (PD-12). Reviewer names, the `reviewer` row key, the reviewer filter and the reviewer options need the explicit ALL review grant (`mayReview`); the filter without it is 403. The workspace needs view scope over the card (else 404) and then the explicit ALL review grant (else 403).
- Family endpoints are unchanged and were re-tested for privacy.

## 4. Review workspace payload

`card` (identity, student, class, term); `current` (the open revision, or the returned revision when nothing is open: number, status, origin, based-on number, frozen `content` with snapshot, remarks, scores, missing subjects, override flag and content hash, submitter, amendment reason); `readiness` (stale and reason, missing subjects, blockers, readyForPublication); `workflow` (status, attention, effective reviewer, assignment history, effective approvals); `actions` (the append-only history of every revision of the card, with actor names and reasons); `released` (`current` and `history`, identity and dates only, no content, kept apart from `current`); `can`. Clarification messages appear as `clarify` actions; the existing clarifications route is unchanged.

## 5. Query behaviour

- Overview: term lookups, one class listing in scope, one fingerprint-candidate read, `counts` (one statement), branch and staff name reads, plus per-class source fingerprints.
- Queue: the same prefix plus one `rows` statement (LIMIT/OFFSET; the total is counted over the filtered CTE independently of the page window, so an out-of-range page returns no rows and still reports the real total). Page size does not change the number of statements (tested).
- Stage, claim, approval, missing-subject and expected-student logic are one CTE, so counts and rows cannot drift apart.
- Known cost: `stale_source` needs the class's current fingerprint, so there are two reads per class that has an open card in scope for the term (batches of 5). This is O(classes), not O(cards). It is the only part not in SQL, because the staleness rule is not expressible there.

## 6. Tests

`tests/report-cards/desk.http.db.test.ts` (real middleware and tenant schema over HTTP, 12 tests): exact counts for ALL; status and attention filters equal overview counts; stable sort and pagination, validation errors; combined filters; ALL, BRANCH and ASSIGNED counts and rows; fail-closed 404s for out-of-scope, unknown and cross-tenant ids; BRANCH review grant gets no workspace, no reviewer data, no review or release; reviewer filter after reassignment; workspace payload for under_review, approved, stale, incomplete and returned cards; family privacy; current versus released history after an amendment; no N+1.

## 7. Verification

**Local evidence** (developer machine, disposable PG16 and Redis, TZ=UTC), on head `1b2d512`:
- `npm test` (apps/api): 2627 tests, 2627 pass, 0 fail. The Desk file `desk.http.db.test.ts` passes 12 of 12, including the out-of-range page assertions.
- `npx tsc --noEmit -p .`: exit 0.
- `npm run check:db-budget`: committed 448, headroom 24, satisfied.
- Web checks: not run locally (no shared contract or web file changed).
- Local `prisma generate` and `prisma validate`: BLOCKED (the schema engine download returned HTTP 403), so neither ran locally.

**GitHub CI evidence** (workflow `CI`, run #528, `pull_request` on PR #135, head `1b2d51288201de80aff42131908b8c030bf3c43a`): completed, success.
- `api`: success. Steps: Verify disposable PostgreSQL test database is configured; Generate Prisma clients; Committed Prisma clients are up to date; Apply public database migrations; API typecheck; Deployment connection budget; API tests (including PostgreSQL-backed suites).
- `web`: success (tests, typecheck, lint, build).
- `audit`: success (`npm audit --omit=dev --audit-level=high`).
- GitGuardian Security Checks: success.
The earlier head `8457ac4` was also green in CI.

**Prisma and migrations:** CI generated the Prisma clients and confirmed the committed clients are up to date, so client generation is verified in CI (it was blocked only locally). There is no `tenant.prisma` and no migration change in this piece. `prisma validate` was not run anywhere, and migration drift was not checked, so both remain unverified. The CI step applies the public migrations only. The R0.2 fail-closed tenant migration gate remains unproven. No live tenant migration was run.

## 8. Findings and limitations

- Action timestamps come from the caller's clock; a reassignment and its paired claim share one timestamp, so their relative order in the history is by id.
- `subject` filter is not provided: the required-subject information is stored as names per revision, not as a filterable id; `incomplete_required_content` covers readiness context.
- The Desk is staff only; families keep their existing endpoints.
