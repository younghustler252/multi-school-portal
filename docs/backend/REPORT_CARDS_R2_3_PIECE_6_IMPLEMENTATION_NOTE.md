# Report Cards R2.3 Piece 6: minimal staff Report Desk UI (discovery and contract note)

Issue #136. Branch `feature/report-cards-r2.3-desk-ui`, created from `feature/report-cards` `c6c9282` (Piece 5 merged via PR #135). Status: **implemented** (Report Desk UI is on `feature/report-cards`); the legacy staff pages were reconciled afterwards, see "Legacy staff pages: reconciled" at the end. Originally this note was discovery only. Source-backed; every route and shape below was read from the API source on this base.

## 1. Web conventions found (apps/web)

| Area | Finding |
|---|---|
| Stack | Next 16 App Router, React 19, TanStack Query 5, axios, zod 4, Tailwind 4, shadcn-style `components/ui` (dialog, sheet, table, select, badge, textarea, skeleton, mobile-card, stat-card, alert-dialog, tabs, loading-button), `sonner` toasts. |
| Routes | `src/lib/routes.ts` (`ROUTES`) is the only place paths live. Pages sit in `src/app/(dashboard)/<area>/...`. Staff work pages exist under `/school/*` with a `/teaching/*` twin for ASSIGNED users. |
| Access | `src/lib/route-access.ts`: one rule table (`staffPage(path, label, icon, anyOf, minScope, extra)`) feeds the route guard, the sidebar and `/home`. UX only; "the API still enforces every request". `useAccess()` wraps `accessOf(permissions)` from `@schoolos/contracts` (`can`, `canAtLeast`, `scopeOf`, `branchChoices`). |
| API client | `src/lib/api/api-client.ts`: `apiCall<T>(config)` returns `data` and throws `ApiError` (`status`, `code`, `fieldErrors`); `API.get/post` is the older never-throws envelope. 401/refresh, tenant mismatch, maintenance are handled centrally. |
| Errors | `normalizeApiError` gives one `ApiError`; UI switches on `code`/`status`. |
| Data | `queryClient` (staleTime 60 s, retry 1). `auth.store` calls `queryClient.clear()` when the session or school changes, so cached Desk data cannot cross a school switch. |
| Shared contracts | `packages/contracts/src/report-cards.ts` holds the web/API shapes. It is **pre-R2.2**: statuses `draft/published/sent`, no revision, review, Desk or workspace types. |
| Tests | Vitest, default `node` environment, tests in `apps/web/tests/<area>/*.test.ts`, hook helper `tests/helpers/render-hook.ts` (real React, no DOM). **No jsdom and no Testing Library are installed.** `vitest.config.mts` says to add jsdom when the first DOM test is written. |
| Existing Report Cards web code | `features/report-cards/*` and the pages `/school/report-cards`, `/teaching/report-cards`, `/family/report-cards`, `/learning/report-cards`. |

## 2. Finding: the existing Report Cards web code is legacy and out of scope

`features/report-cards/services/report-card.api.ts` calls endpoints that the API does not have or has changed: `POST /report-cards` (server: `/generate`), `/bulk`, `/bulk-status/:id`, `PUT /:id` (server: `/:id/remarks`), `/send`, `/me`, `/my-children`, and `POST /publish` with `{ termId }` (server: `{ ids, allowMissing }`, approved cards only). This is the "general frontend/API reconciliation" the issue excludes. **The Desk will not import or call any of it**; it gets its own feature folder. The legacy pages were left untouched by Piece 6 and listed as an out-of-scope finding; they were reconciled in the later close-out (below). No Desk path calls `/unpublish`, `/publish`, `/generate` or any legacy route.

## 3. Real API contracts the Desk will use (all under `/report-cards`, tenant from the session host)

Read (Piece 5, staff only: ALL/BRANCH/ASSIGNED view; OWN and non-staff get 403):
| Call | Key shapes |
|---|---|
| `GET /desk/overview?termId&branchId&classId&teacherId&reviewerId` | `{ term{id,name,session}, scope, counts{total, byStage{expected,draft,submitted,under_review,returned,approved,published}, readyForPublication, attention{returned_awaiting_correction, submitted_awaiting_claim, under_review, stale_source, incomplete_required_content, approved_awaiting_release}}, filterOptions{branches[], classes[{id,name,branchId}], teachers[], reviewers?[{userId,name,count}]}, can{review, reassign, publish} }` |
| `GET /desk/queue?...same filters, status, attention, page, limit` | `{ data: Row[], meta{total,page,limit,totalPages,hasNext,hasPrev} }`. `Row`: `key, cardId\|null, stage, readyForPublication, hasReleased, student{id,name,admissionNumber}, class{id,name,branchId}\|null, revision{number,submittedAt}\|null, missingSubjects, attention[], reviewer?{userId,name}\|null (review holders only)`. `status` also accepts `ready_for_publication`. limit max 100, default 25. Out-of-range page: `data: []` with the real `meta.total` (PR #135 fix). Unknown keys, bad enums: 400. |
| `GET /:id/review/workspace` | `{ card{id,student,class,term}, current{revisionId,number,status,origin,basedOnNumber,content{snapshot,teacherRemark,principalRemark,totalScore,averageScore,position,outOf,missingSubjects[],incompleteOverride,contentHash},submittedAt,submittedBy,amendmentReason}\|null, readiness{stale,staleReason,missingSubjects,blockers[{code,message}],readyForPublication}, workflow{status,attention,reviewer,assignments[{actionId,reviewer,via}],approvalEffective,approvals[{actionId,by,at}]}, actions[{id,revisionNumber,action,step,actor,reason,fromStatus,toStatus,refersToActionId,at}], released{current{number,releasedAt}\|null, history[{number,status,origin,releasedAt,supersededAt,amendmentReason}]}, can{review,reassign,release} }`. 404 if the card is out of view scope; 403 without the explicit ALL review grant. |

Lifecycle writes (Piece 3; bodies strict, actor always from the session):
| Action | Call | Body | Success data | Server gate |
|---|---|---|---|---|
| Submit draft | `POST /:id/review/submit` | `{}` | `{cardId, revisionId, revisionNumber, contentHash}` | 404 view, 403 generate + class, 409 state |
| Open correction | `POST /:id/review/correct` | `{}` | `{cardId, revisionId, revisionNumber, basedOnRevisionId}` | same; 409 `REPORT_CARD_NOT_RETURNED` |
| Recall | `POST /:id/review/recall` | `{}` | `{cardId, revisionId}` | submitter only, while unclaimed; 409 `REPORT_CARD_ALREADY_CLAIMED` |
| Claim | `POST /:id/review/claim` | `{}` | `{cardId, revisionId}` | explicit ALL review; strict separation 403 |
| Approve | `POST /:id/review/approve` | `{}` | `{cardId, revisionId, selfApproval}` | effective reviewer only; `selfApproval: true` drives the audit warning |
| Return | `POST /:id/review/return` | `{reason}` (1 to 500) | `{cardId, revisionId, ...}` | submitted or under_review |
| Return approved (stale) | `POST /:id/review/return-approved` | `{reason}` | `{..., invalidated}` | approved only |
| Reassign | `POST /:id/review/reassign` | `{reviewerUserId (uuid), reason}` | `{cardId, revisionId, from, to}` | `review_manage` explicit ALL; under_review only; 422 `REPORT_CARD_REVIEWER_INELIGIBLE`; 409 `REPORT_CARD_SAME_REVIEWER` |
| Clarify | `POST /:id/review/clarify` | `{message}` (1 to 2000) | `{cardId, revisionId, actionId}` | review (ALL) or a submitter of this card |
| Clarifications | `GET /:id/review/clarifications` | | `{cardId, clarifications[{id,revisionId,revisionNumber,authorId,message,createdAt}]}` | same |

Error contract the UI maps: 400 (`REPORT_CARD_REASON_REQUIRED`, `REPORT_CARD_MESSAGE_TOO_LONG`, validation), 401/session (central), 403 (`FORBIDDEN`, separation of duties, not claimer, not submitter, not your class), 404 (`NOT_FOUND`, same for hidden and missing), 409 (`REPORT_CARD_WRONG_STATE`, `_NOT_RETURNED`, `_NOTHING_TO_REVIEW`, `_ALREADY_CLAIMED`, `_EMPTY`, `_ILLEGAL_TRANSITION`, `_SAME_REVIEWER`), 422 (`_REVIEWER_INELIGIBLE`). Messages from the API are plain language and are shown as sent.

## 4. Decisions and gaps found (need owner direction where marked)

1. **Contracts are missing (additive change).** The Desk types do not exist in `packages/contracts`. Proposal: a new `packages/contracts/src/report-desk.ts` (exported from `index.ts`) with the interfaces above plus zod request schemas for return, reassign and clarify. No API code changes. This is the "contract alignment" point and gets a contract test.
2. **Authorization comes from the server, not from permission keys.** `holdsEverything` (School Admin) lists every key, including `report_cards.review`, but the API (PD-1, explicit grant) refuses School Admin's blanket access. So action buttons are gated on the server fields `overview.can.review`, `overview.can.reassign`, `workspace.can` and on the row stage, never on `useAccess()` alone. A 403 from the API still renders a clear "not allowed" message.
3. **GAP: no endpoint lists eligible reviewers.** Reassignment needs a target `reviewerUserId`. The only server-provided reviewer list is `overview.filterOptions.reviewers`, which contains **reviewers who currently hold a revision in scope**, not every eligible reviewer. A reviewer with no current work cannot be picked from it. Options: (A) ship the picker from that list and document the limitation (recommended for now, no backend change); (B) add a small read-only endpoint listing eligible reviewers (backend change, needs your approval); (C) defer the reassignment control. **Please choose.**
4. **Teachers (preparers) have no workspace.** The workspace needs the explicit ALL review grant, so teachers act from the queue only: submit (stage draft), open correction (stage returned), recall (stage submitted, only if they are the submitter; the server decides), and clarification (the clarify and read routes allow a submitter). The queue row has no `can` flags, so those buttons follow the row stage plus `report_cards.generate`, and the API stays the authority.
5. **Elapsed time** is shown only as informational text from `revision.submittedAt` ("submitted 3 days ago"), no colours, thresholds or wording like overdue (G4).
6. **Self-approval**: `approve` returns `selfApproval`; the UI shows the audit warning. Strict separation refusals (403) show the API message.
7. **Tests need a DOM.** No jsdom or Testing Library exist. Proposal: add dev dependencies `jsdom`, `@testing-library/react`, `@testing-library/user-event`, `@testing-library/jest-dom` to `apps/web` (lockfile change, no runtime effect), enabled per file with `// @vitest-environment jsdom` as the config comment anticipates. Fallback if you prefer no new dependency: pure-logic tests plus `renderToString` and the existing `renderHook` helper, with no click-through tests. **Please approve one.**
8. **Family privacy**: the Desk touches no family route or DTO. Desk routes are staff-only (route rule `personas: STAFF`), and the tests assert that family pages and DTOs in the contracts carry no workflow fields.

## 5. Proposed screens and component breakdown

Routes: `ROUTES.school.reportDesk = /school/report-desk` and a `ROUTES.teaching.reportDesk` twin (same page component, `supersededBy` like Report cards), one `staffPage` rule (`report_cards.view`, ASSIGNED) so sidebar, guard and `/home` agree. Selected card: `?card=<id>` opens the workspace in a side sheet, so the queue state and the URL filters stay put (filters, page and card live in the query string).

```
apps/web/src/features/report-desk/
  services/report-desk.api.ts      apiCall wrappers for the contracts in section 3 only
  hooks/use-report-desk.ts         grouped: useDeskOverview, useDeskQueue, useReviewWorkspace, useClarifications, one useLifecycleAction mutation factory (invalidates the desk keys)
  lib/desk-model.ts                pure: stage and indicator labels, row action eligibility, error to message, URL <-> filter state, page clamp
  components/desk-overview.tsx     counts cards (stage counts, ready for publication, attention indicators) from the server counts
  components/desk-filters.tsx      term, branch, class, teacher, reviewer (only if the server sent reviewers), status, attention
  components/desk-queue.tsx        table (desktop) and mobile cards, server total, empty and out-of-range page states, pagination
  components/desk-row-actions.tsx  submit, open correction, recall (stage based, API decides)
  components/review-workspace.tsx  header, readiness and blockers, frozen content, remarks, workflow and reviewer and approval, action history, released history, clarifications
  components/review-action-bar.tsx claim, approve (self-approval warning), return, return approved, reassign; shown from server `can` and workflow status
  components/reason-dialog.tsx     mandatory reason (return, return approved, reassign) with the 500 limit
  components/clarification-panel.tsx list and send (2000 limit)
  components/desk-states.tsx       loading, empty, error, forbidden, conflict
apps/web/src/app/(dashboard)/school/report-desk/page.tsx  (+ teaching twin re-exporting it)
packages/contracts/src/report-desk.ts                     additive contract types and request schemas
```

Conflict and stale handling: after any action the desk and workspace queries are invalidated; a 409 shows the server message and refetches so the user sees the current state.

## 6. Test plan (once decision 7 is made)

Overview counts from fixture; queue filters and URL state; pagination including out-of-range page keeping the server total; workspace rendering of each section and the current-versus-released separation; each action path (submit, correct, recall, claim, approve with and without `selfApproval`, return and return-approved with mandatory reason, reassign with reason, clarify); control visibility from server `can`, stage and 403; school or session change clears cached Desk data; 403, 404 and 409 handling; no call to any non-contract URL (asserted against the service's URL list); family DTO privacy; contract test for the new `report-desk` types. Then `npm run test`, `typecheck`, `lint` and `build` in `apps/web`, reported separately from CI.

## 7. Verification of this note

(Historical, from the discovery stage: source-read only. The Desk UI and its tests have since been built and integrated.)

## 8. Slice 1 implementation status (read-only Desk)

Built: additive contracts (`packages/contracts/src/report-desk.ts`, with API parity tests); `apps/web/src/features/report-desk` (service, pure model, grouped `use-report-desk.ts`, overview counts, filters, queue, states, screen, page wrapper); routes `/school/report-desk` and `/teaching/report-desk` (rule `report_cards.view`, ASSIGNED, School entry superseded by Teaching); dev-only DOM test dependencies. No backend change, no legacy report-card import, no `/publish` call, family routes untouched.

Slice 1 had no lifecycle controls, workspace or reassignment; slice 2 (section 10) adds them.

Known limitations (decisions on #136): the reviewer filter, and later the reassignment picker, list only reviewers currently holding work in the returned scope (`overview.filterOptions.reviewers`), not a directory of eligible reviewers; the server stays authoritative.

Local verification at `555d3b3`: web `vitest` (37 files, 375 tests) passed, `tsc --noEmit` clean, `eslint` 0 errors. `next build` could not complete locally: the build fetches Google Fonts and the sandbox proxy refuses that host. It is unverified until CI. CI has not run (no PR).

## 9. Slice 1 review findings (owner checkpoint on `555d3b3`) and resolutions

**1. Reporting period.** Existing source, no new endpoint: `GET /sessions` (`sessions.view`, granted to every staff, student and guardian persona; `sessions.permissions.ts`) returns every school year newest first, each with its `terms` (id, name, dates, `isCurrent`), via the existing web `useSessions()` hook (`features/school/hooks/use-sessions.ts`, `sessionApi.list`). The Desk now renders a "Reporting period" select from it (`termOptions` in `desk-model.ts`). The selected term is `filters.termId ?? overview.term.id`, so with no `termId` the server's current term is shown selected. Choosing a term passes `termId` to both reads, resets to page 1 and clears the term-bound filters (class, class teacher, reviewer; status and branch are kept). "Clear filters" keeps the chosen term. If the sessions list is unavailable (error or empty) there is no selector and the Desk is current-term only, showing the server's term; nothing is invented. Whether the API accepts a term that is not the current one is the server's decision (400/404 are shown with its message).

**2. Error states.** Screen tests now cover 400 (`invalid`) and 422 (`conflict`) on the queue read, and a failed overview read, each asserting the API message, the layout kind and no retry; unreachable still offers a retry. Honest scope: in practice the Desk reads can return 400 (bad filter or term) but not 422, which only the reassign write returns (`REPORT_CARD_REVIEWER_INELIGIBLE`); the 422 case is covered here as the shared mapping and will be exercised on the real action in slice 2.

**3. Lockfile.** Rebuilt from the pre-dependency lockfile (`6cd7ee5`) so that existing resolutions are kept. Result against `6cd7ee5`: 640 added lines, 6 removed. The only changed existing packages are `lru-cache` 11.5.3 to 11.6.3 and `tough-cookie` 6.0.2 to 6.1.1, which `jsdom@31` requires (`^11.6.0`, `^6.1.1`); plus the `peer` flag dropped on lru-cache. Vitest stays at the root at its previous version; no rolldown, vite, postcss or other tooling moves. The earlier churn came from `@testing-library/jest-dom@8` peer-requiring Vitest 5, which forced npm to re-resolve Vitest; `jest-dom` is now `^6.9.1` (peer `@testing-library/dom`, already in the graph), so no Vitest change is needed. Generated with `npm@11 install --package-lock-only` over the old lock (npm 10 crashes on this tree); verified with `npm ci` under npm 10 (1010 packages) and `npm ls` (no invalid or missing).

**4. React alignment.** Facts: `apps/web/package.json` pins `react` and `react-dom` 19.2.4 and `next` 16.4.6, all installed in `apps/web/node_modules`; the repository root holds a separate React/ReactDOM 19.2.8 that hoisted packages (for example `@base-ui/react`) resolve. My earlier fix pointed tests at the root copies; that was wrong. Now tests use the application workspace's 19.2.4: `resolve.alias` sends `react` and `react-dom` to `apps/web/node_modules`; `@tanstack/react-query`, `@base-ui`, `@floating-ui/react`, `@radix-ui`, `lucide-react` and `sonner` are inlined so the alias applies to them; and `tests/setup/react-resolution.ts` redirects the CommonJS `require("react")` and `require("react-dom")` that Testing Library makes. `tests/report-desk/react-alignment.test.ts` fails if app code, Testing Library or `package.json` disagree. What I could not verify: `next build` (below), so I make no claim about the bundler's own React handling at runtime beyond the declared and resolved versions. The root-hoisted 19.2.8 for hoisted UI packages is pre-existing and unchanged.

**Verification after the fixes (local, not CI)**
- `npx vitest run` (apps/web): 38 files, 382 tests passed
- `npm run typecheck`: clean; `npm run lint`: 0 errors, 62 existing warnings
- `npm ci` (npm 10) and `npm ls`: clean
- `npm run build`: not verified; Google Fonts is blocked by the sandbox proxy. CI not run (no PR).

## 10. Slice 2: review workspace and lifecycle controls

**Built** (all under `apps/web/src/features/report-desk`, plus tests; no backend, contract or family change):
- `lib/desk-actions.ts` (pure): which controls to offer. `components/review-workspace.tsx` (side sheet, `?card=<id>` in the address bar), `desk-row-actions.tsx`, `reason-dialog.tsx` (one dialog for mandatory reasons and clarification messages), `reassign-dialog.tsx`, `clarification-panel.tsx`; `hooks/use-report-desk.ts` gains `useDeskWorkspace`, `useDeskClarifications`, `useDeskAction`.
- Workspace sections, all from `GET /:id/review/workspace`: student, class and term; current revision (origin, based-on, remarks, totals); workflow (state, effective reviewer, approval in effect, submitter and elapsed time, informational only); readiness (stale source, missing subjects, blockers); append-only action history; released history and the version families see; clarifications from `GET /:id/review/clarifications`.
- Reviewer controls come only from the server: `workspace.can.review` and `workspace.can.reassign`, combined with `workflow.status`. Claim at submitted; approve at under_review; return at submitted or under_review (reason required, max 500); return an approved card (reason required); reassign at under_review (reason required, only when `can.reassign`). Clarify (max 2000) when the caller can review.
- Queue rows (teaching and school): submit at draft, open correction at returned, recall at submitted, clarify at submitted, under_review or returned. These are chosen by stage only, so they are not presented as guaranteed permission: a 403, 409 or 422 shows the server's message and every Desk read is refetched. "Open review" appears only when `overview.can.review`; the teaching route therefore exposes no workspace for callers the server does not allow.
- Self-approval: the notice appears only when the approve response says `selfApproval: true`.
- After any action, success or failure, all `report-desk` queries are invalidated; a reason or clarification dialog stays open and shows the server's message on failure.

**Reassignment (decision 1, option A):** targets are only `overview.filterOptions.reviewers` minus the current reviewer. The dialog says they are reviewers who currently hold report cards in the viewed scope and not everyone who could review; an empty list shows an "unavailable" state with no target; the server's 422 is shown and is authoritative. Known limitation: a reviewer with no work in scope cannot be chosen.

**Tests** (`tests/report-desk/report-desk-actions.test.tsx`, 25 cases, real clicks and typing with Testing Library): row actions per stage and route called; no action for approved, expected or no card; 403 and 409 refusals with refetch; clarification limit, trimming and send; "Open review" gating; workspace sections rendered from the fixture; the exact control set for six status and `can` combinations; claim and approve, self-approval notice shown and not shown; approve refused; return and return-approved with mandatory, trimmed reason, 500 limit and server refusal keeping the dialog open; reassignment picker contents, wording, 422, empty state; clarification list and send; workspace 403 and 404. `family-privacy.test.ts` asserts no family or learning page references the Desk and the Desk imports nothing from the legacy report-card feature. The API test (earlier) asserts every service call uses a contract URL.

**Not covered:** school-context change clearing cached Desk data relies on the existing auth-store `queryClient.clear()` and the `report-desk` key prefix; it is not re-tested here. Visual and keyboard behaviour was not exercised in a browser (jsdom only).

**Verification (local, not CI):** `npx vitest run` in `apps/web`: 40 files, 407 tests passed. `npm run typecheck` clean. `npm run lint` 0 errors, 62 existing warnings. `next build` still unverified (Google Fonts blocked here). CI has not run.

## 11. Slice 2 review corrections

**Frozen revision content.** The workspace now renders `current.content.snapshot`, read-only (`components/frozen-content.tsx`, `lib/snapshot.ts`). Shape source: `CardSnapshot`, `StudentResult` and `SubjectResult` in `apps/api/src/modules/report-cards/domain/report-card.policy.ts`, built by `ReportCardBuilder.snapshotFor` and returned unchanged by `desk.usecases.ts` (`snapshot: current.snapshot`). The contract types it as `unknown` and was not changed; `readSnapshot` reads it defensively and drops anything missing or of the wrong type instead of inventing it. Shown: generation time; per subject the teacher, every assessment part with score of maximum (or "absent"), CA, exam, total, grade and remark, subject position; subjects missing from the revision; subjects counted, total, average, overall grade and remark, class position; attendance summary. If the snapshot is not an object with a `result`, the workspace says the frozen content could not be read and shows nothing in its place. The content is plain text in a table: no input, button or editable element.

**Approval evidence.** Under "Approval" the workspace keeps the clear boolean line ("Approved and in effect" or "No approval in effect") and, from `workflow.approvals`, lists each effective approval as "Approved by <name>, <time>" (an unnamed approver is shown as "Unnamed"). No list when nothing is in effect. Workspace only: the Desk, its routes and DTOs are not exposed to family or student views (asserted by `family-privacy.test.ts`).

**Tests** (`tests/report-desk/review-workspace-content.test.tsx`, 6 cases): fixture snapshot mirroring `CardSnapshot` with subject parts, an absent part, a missing subject, overall grade, position and attendance, each value asserted; read-only (no textbox, spinbutton, combobox, button, input, textarea, select or contenteditable inside the frozen content); unreadable snapshot message; `readSnapshot` tolerance of malformed input; approver and time shown beside the boolean; no list when none is in effect and unnamed approver wording.

**Scope:** Report Desk workspace, tests and this note only. No backend, contract, lifecycle or family change.

**Fresh local verification (not CI):** `npx vitest run` in `apps/web`: 41 files, 413 tests passed. `npm run typecheck` clean. `npm run lint` 0 errors, 62 existing warnings. `next build` still unverified (Google Fonts blocked here). CI has not run.

## 12. Pass/fail correction

The frozen content now shows the snapshot's own `isPass`: a "Result" column per subject (`SubjectResult.isPass`) and an "Overall result" line (`StudentResult.overallGrade.isPass`), as "Pass", "Fail" or "Not set" when the snapshot has no value. Nothing is recalculated: no pass mark, grade or score is compared in the web app, so a subject can read "Fail" beside a high total or "Pass" beside grade F exactly when the snapshot says so. `readSnapshot` reads `overallIsPass` only when it is a boolean.

Test (`review-workspace-content.test.tsx`): a fixture with a failing subject carrying a high total and grade A, a passing subject with grade F and total 30, a subject with no `isPass`, and an overall `isPass: false` asserts Fail, Pass, Not set and an overall Fail; the base fixture asserts Pass for both. `readSnapshot` is asserted to return null for a missing overall value.

Fresh local verification (not CI): `npx vitest run` in `apps/web`: 41 files, 414 tests passed; `npm run typecheck` clean; `npm run lint` 0 errors, 62 existing warnings. `next build` still unverified (Google Fonts blocked here). CI has not run. Scope unchanged; no PR.

## 13. Final verification and handoff

Branch `feature/report-cards-r2.3-desk-ui`, based on `feature/report-cards` @ `c6c9282`. Code head before this note: `1402f3c5e97c23b28de48dbd4d572f930f86c2f4` ("Report Cards R2.3 Piece 6: show snapshot pass/fail per subject and overall without recalculation"). The final head is the commit that adds this section; the issue update names its full SHA.

**Commits** (oldest first): `6cd7ee5` discovery note; `8abb4ab` DOM test dev dependencies; `031eac0` additive contracts and parity tests; `555d3b3` read-only Desk; `88ee575` term selector, 400/422 tests, minimal lockfile, app-aligned React; `77a51ef` workspace, row actions, dialogs; `ca71417` slice 2 note; `563e77f` frozen content and approval evidence; `f1b2d9c` correction note; `1402f3c` pass/fail; then this section.

**Scope check against `origin/feature/report-cards` (`git diff --name-only`, 37 files before this section):** `apps/web` (Desk feature, two route pages, `routes.ts`, `route-access.ts`, tests, `vitest.config.mts`, `package.json`), `packages/contracts/src/report-desk.ts` and its index export, `apps/api/tests/contracts/parity.test.ts`, `package-lock.json`, and the notes. No file under `apps/api/src`, no schema or migration, no family or learning page or DTO, no `features/report-cards` file. The only added line containing `/publish` is a comment saying the Desk does not call it. `report-desk-api.test.ts` asserts every service call uses a contract URL and `family-privacy.test.ts` asserts no family or learning page references the Desk and the Desk imports nothing legacy.

**Final local verification on this head (not CI):**
- `cd apps/web && npx vitest run`: 41 files, 414 tests passed
- `cd apps/web && npm run typecheck` (`tsc --noEmit`): exit 0, no errors
- `cd apps/web && npm run lint` (`eslint`): exit 0, 0 errors, 62 existing warnings
- `cd apps/api && npx tsx --import ./tests/setup/env.ts --test tests/contracts/parity.test.ts`: 23 of 23 passed

**Remaining limitations**
- `next build` (`npm run build`) is unverified: the sandbox proxy refuses the Google Fonts fetch the layout needs. It must be confirmed by CI or a local run with network access.
- No CI has run; there is no PR.
- No browser verification: tests run in jsdom only, so layout, responsive behaviour, focus handling in sheets and dialogs, and keyboard flow were not exercised in a real browser.
- The bundler's own React handling at runtime is unverified (see section 9).
- Reassignment targets are limited to reviewers returned in the overview (decision 1).
- Row actions are chosen by stage; the server decides.
- School-context change relies on the existing auth-store `queryClient.clear()`; not re-tested.
- Prisma generate and validate could not run locally (unchanged environment limit); no Prisma input changed in this piece.


## Legacy staff pages: reconciled (integration close-out, Issue #136)
The two routable pages `/school/report-cards` and `/teaching/report-cards` called endpoints the API no longer has (`POST /report-cards`, `/bulk`, `/bulk-status/:id`, `PUT /:id`, `/:id/send`, `POST /publish {termId}`). They now share one component, `features/report-cards/components/staff-report-cards.tsx`, that calls only registered routes:
- list a class: `GET /report-cards?classId&termId`;
- build drafts: `POST /report-cards/generate {classId, termId}` (needs `report_cards.generate`);
- remarks: `PUT /report-cards/:id/remarks` (teacher remark needs `report_cards.generate`, principal remark `report_cards.principal_remark`; only the fields typed are sent);
- publish: `POST /report-cards/publish {ids}` (needs `report_cards.publish`). The API still refuses any card that is not approved; the page shows the reason and points to the Report desk. Nothing bypasses the R2.3 lifecycle. Submit, review, approve, return and release stay in the Report desk, linked from the page.
Removed with no replacement (no such route exists or should): bulk generation and its job polling, "Send" (guardians are told on publication), publish-all-by-term, and the legacy client methods, hooks and types. Export ZIP stays on the school page (`report_cards.export`). Both menu entries remain: "Report cards" (build, remarks, publish) and "Report desk" (review and release).
Guard test: `apps/web/tests/report-cards/staff-pages-contracts.test.tsx` reads the API route files and fails if any web Report Cards client call, or any Desk route, is not registered, if a legacy path reappears, or if either page sends anything but the contract payloads.
