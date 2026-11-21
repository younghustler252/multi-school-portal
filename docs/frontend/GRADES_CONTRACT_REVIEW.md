# Grades contract review (web ↔ backend)

Status: review only, no implementation. **Reconciled 2026-12-05** against the current source: `refactor/api` at `c59a315` (grades module under `apps/api/src/modules/grades`, `foundation/`, `packages/contracts/src/me-permissions.ts`) and `refactor/web` at `b3797f4`. The first version of this document (2026-11-21) was based on `docs/backend/modules/grades.md`, which is itself a 2026-11-06 snapshot; where the two disagree, the source code is treated as authoritative. Route existence and request/response compatibility are kept separate, as in `CONTRACT_AUDIT.md`. Nothing here was run against a live API, and no test or CI check was run for this review.

## 1. Verdict

The old web grades screens are built on a contract that no longer exists, so those screens need a rebuild, not a path fix. **The web has already started that rebuild:** web PR #72 (merged into `refactor/web`) added the new types, service, hooks and pure rules for the sheet workflow (`features/grades/types/sheet-contract.types.ts`, `services/grades-contract.api.ts`, `hooks/use-grade-sheets.ts`, `lib/sheet-rules.ts`, with tests in `tests/lib/grade-sheet-*.test.ts`). **No screen uses them yet.** The three grades pages, the student portal hook and the guardian portal still call the old service (`services/grade.api.ts`) and the old guardian call.

| Web call (old service, still in use) | Backend today |
|---|---|
| `GET /grades` with `classSubjectId`, `isPublished` (school, teaching and insights pages) | Route exists, but the query is strict and accepts only `page, limit, studentId, classId, subjectId, termId`; the other params are rejected. The response shape is different (section 3) |
| `POST /grades`, `PUT /grades/:id` | No route. Scores are saved per sheet |
| `POST /grades/bulk` | Replaced by `PUT /grades/sheets/:classSubjectId/scores` |
| `POST /grades/publish` | Replaced by the workflow `submit, approve, publish, lock`, one POST each, per sheet |
| `GET/PUT /grades/config` | Replaced by `/grades/scales` and `/grades/schemes` (per level) |
| `GET /grades/me` (student portal hook) | No route. A student uses `GET /grades` (OWN scope, published only) |
| `GET /grades/my-children` (`guardian-portal.api.ts`) | No route. A guardian uses `GET /grades?studentId=` (OWN scope, linked children, published only) |

The new service in `grades-contract.api.ts` targets routes that exist: `/grades/sheets`, `/grades/sheets/:id`, `.../scores`, `.../:action`, `.../reopen`, `/grades`, `/grades/scales`, `/grades/schemes` and their `PUT`/`DELETE` by level. Its response types match the backend source read for this review (section 3); that comparison was by reading, not by running.

## 2. Endpoints (backend, all under `/api/v1/grades`, school realm)

All routes need `authenticate` and a school tenant. Setup bodies and sheet bodies are strict (unknown fields are rejected).

| Method | Path | Permission | Notes |
|---|---|---|---|
| GET | `/scales`, `/schemes` | `grades.view` | All four levels (`default, primary, jss, ss`); a level with nothing of its own shows the default and `usesDefault: true` |
| PUT | `/scales/:level` | `grades.config` + plan feature `grading.custom` | Body `{bands[1..15]}`, each `{minScore, grade, remark, isPass}`; `minScore` from 0 to below 100 |
| PUT | `/schemes/:level` | `grades.config` (no plan feature) | Body `{components[1..8]}`, each `{name, kind: ca|exam, maxScore}`; maxima must add up to exactly 100 |
| DELETE | `/scales/:level`, `/schemes/:level` | `grades.config` | `default` cannot be removed (409 `GRADES_DEFAULT_REQUIRED`); removing a level that has none of its own is 404. The scale delete does not check the plan feature |
| GET | `/sheets` | `grades.view` | Paged (`limit` 1..100, default 20); `termId` (default: the term marked current; an empty list if none is current), `classId`, `subjectId`, `status` (`draft` also matches classes with no sheet row yet) |
| GET | `/sheets/:classSubjectId` | `grades.view` | One sheet with students, parts, summary, history and `can` flags |
| PUT | `/sheets/:classSubjectId/scores` | `grades.enter` | `{entries[1..200]{studentId, scores[1..8]{position, score?, absent?}}}` |
| POST | `/sheets/:classSubjectId/submit` | `grades.submit` | |
| POST | `.../approve` | `grades.approve` | |
| POST | `.../publish` | `grades.publish` | Rechecks completeness, regrades with the current scale, ranks, publishes, and freezes the scale used |
| POST | `.../lock` | `grades.publish` | |
| POST | `.../reopen` | `grades.approve` while submitted/approved, `grades.reopen` once published/locked | Body `{reason}` 5..500 characters. The route accepts either permission; the right one is checked inside |
| GET | `/` | `grades.view` | Results list: `studentId, classId, subjectId, termId`; `limit` 1..100, default 20 |

The route id is the **`ClassSubject.id`**, not the result-sheet id. Scale and scheme `PUT`/`DELETE` return the full `levels` envelope again (section 3). Permission scopes in the registry: `grades.view` ALL/BRANCH/ASSIGNED/OWN; `grades.enter` and `grades.submit` ALL/ASSIGNED; `grades.approve`, `grades.publish`, `grades.reopen` (sensitive) and `grades.config` ALL only.

## 3. Response shapes (from the use cases and mappers)

- **Sheet list item:** `{classSubjectId, status, class{id,name}, subject{id,name,code}, teacher{id,name}, term{id,name,session{id,name}|null}, students, complete}`. A class-subject with no sheet row has `status: "draft"`. Wrapped in the standard paginated envelope.
- **Sheet detail:** `{id|null, classSubjectId, status, class, subject, teacher, term, parts[{position,name,kind,maxScore}], students[{student{id,name,admissionNumber}, scores[{position,score|null,absent}], total, grade, remark, position}], summary{students,complete,incomplete}, history{submittedAt,approvedAt,publishedAt,lockedAt,reopenedAt,reopenReason}, can{enter,submit,approve,publish,lock,reopen}}`. The `can` flags combine permission, scope and current status. **The UI should show workflow buttons from `can`, not from role names or permission keys.** `parts` come from the sheet once scores exist or the sheet is past draft; a draft with nothing entered yet follows the school's current scheme.
- **Save scores result:** `{status, saved, unchanged, skipped[{student|null, studentId, reason: duplicate_entry|not_on_class_list|invalid_score, message?}], summary{students,complete}}`. Partial saves are normal: valid entries are saved, the rest are reported. `message` is set for `invalid_score`.
- **Result row (`GET /grades`):** `{id, student{id,name,admissionNumber}, class{id,name}, subject{id,name,code}, term{id,name,session|null}, status, scores[{name,kind,maxScore,score|null,absent}], total, grade, remark, position, outOf}`. There is no `caScore`/`examScore`, no `isPublished` and no `classSubjectId` on the row.
- **Scales:** `{levels[{level, usesDefault, scale{id,name,bands[{minScore,upTo|null,grade,remark,isPass}]}|null}]}`, highest band first; `upTo` is the next band's start (exclusive), `null` for the top band. Writes send `bands[{minScore,grade,remark,isPass}]` (no `maxScore`).
- **Schemes (confirmed from the mapper):** `{levels[{level, usesDefault, scheme{id,name,total,components[{name,kind,maxScore,position}]}|null}]}`. Writes send `components[{name,kind,maxScore}]`.
- **Transition result:** `{classSubjectId, status}`.

## 4. Workflow (state machine)

`draft → submitted → approved → published → locked`. `reopen` takes any non-draft sheet back to draft (reopening a draft is a 409). Scores can be changed **only in draft**. Approval is required: `REQUIRE_APPROVAL` is a constant set to `true`, so `publish` is allowed only from `approved`.

- **Submit** and **publish** both need every student on the class list to have every part entered or marked absent. Submitting when no sheet row exists yet answers `GRADES_SHEET_INCOMPLETE` listing every student, or `GRADES_SHEET_EMPTY` if the class list is empty.
- **Reopen** hides the grades from students and guardians at once (the rows are unpublished and the sheet is back to draft), clears the earlier submit, approve, publish and lock details and the frozen scale, and records who reopened it, when, and why. `history.reopenedAt` and `reopenReason` show it.
- Every move and every score save is audited.

Error codes the UI must handle: `GRADES_SHEET_NOT_EDITABLE` (409, `{status}`), `GRADES_ILLEGAL_TRANSITION` (409, `{action,status}`), `GRADES_SHEET_INCOMPLETE` (409, `{missing[{student,missing[]}]` first 50, `total}`), `GRADES_SHEET_EMPTY` (409), `GRADES_SCALE_INVALID` / `GRADES_SCHEME_INVALID` (400, `{problems[]}`), `GRADES_DEFAULT_REQUIRED` (409), `GRADES_LEVEL_INVALID` (400), plus 403 for "only a subject you teach", "cannot see this mark sheet" and "not allowed to ...", and 404 "Mark sheet" / "Grading scale" / "Assessment scheme". A plan without `grading.custom` gets the feature-gate error on `PUT /scales/:level` (`FEATURE_NOT_AVAILABLE` per the entitlements contract; the exact response was not re-read here).

## 5. Who may do what (scope), from the route middleware and `grades-scope.ts`

- **Enter and submit:** `ALL`, or `ASSIGNED` = the **teacher of that subject** in that class. A class teacher can view every subject of the class they lead but cannot enter or submit unless they also teach that subject. `BRANCH` is never offered for these two.
- **View (sheet list, sheet detail, results):** `ALL`; `BRANCH` = staff, decided by the class's branch, view only (no branches means nothing is shown); `ASSIGNED` staff = subjects they teach plus all subjects of classes they lead; `OWN` = a student sees their own results, a guardian sees linked children's results, **published or locked only**.
- **Sheets list and detail have no OWN scope.** A student or guardian gets an empty list from `/grades/sheets` and a 403 from the sheet detail. They use `GET /grades`.
- **Approve, publish, lock, reopen:** the permission is checked with no class or branch limit (the permissions only exist at scope ALL). Reopen needs `grades.approve` while the sheet is submitted or approved, and `grades.reopen` once it is published or locked.
- **Scales and schemes:** the read routes need only `grades.view`, which the student and guardian personas can hold at OWN, so they can read setup if their role has the permission. Which default roles actually hold it was **not checked** here.
- **Family visibility after reopen:** the results list stops returning the sheet's grades to students and guardians as soon as the sheet is reopened, and they return only after it is published again.

## 6. Workflow issues found in the current web (rechecked against `refactor/web` at `b3797f4`)

1. **Roster source is wrong (still true).** `school/grades` and `teaching/grades` still build the roster from `useEnrolments` plus `useStudents({ limit: 500 })`. The sheet detail already returns the class-list students, so both fetches should go once the screens move.
2. **One "Save" plus "Publish" button cannot express the workflow (still true).** The old pages use `useBulkEnterGrades` and `usePublishGrades`. Under the new model the teacher stops at submit; approve, publish, lock and reopen are separate steps with separate permissions. The new `availableActions(can)` helper in `sheet-rules.ts` is the intended way to drive the buttons.
3. **Completeness is a hard gate.** A missing part is not zero; an absent part counts as 0 in the total. The screens need a per-student missing-parts display and a per-part absent control. `missingParts` exists in `sheet-rules.ts`; the old number inputs have neither.
4. **Total, grade and position are computed by the server and never by the web.** They are null until every part of a student's row is entered (see B3 and B7 for when they appear).
5. **Score input must follow `parts`**, not a fixed CA/exam pair (1 to 8 parts per scheme).
6. **Partial saves.** `skipped[]` must be shown per student; `invalid_score` carries a message. The new rules file has skip-reason labels.
7. **Subject-teacher visibility.** The teaching page relies on `useMyClasses`; class teachers see all subjects of their class read-only, so entry must be offered only when `can.enter` is true.
8. **Grading config tab edits `maxScore` bands (still true) and its plan gate is partly there.** The new model has start scores only, per level, with `isPass`. The tab already wraps the editor in `<FeatureGate feature="grading.custom">`. **Entitlements are merged on the backend** (commit `01da47a`, through PR #57 on 2026-11-21; the `MyPermissions` contract in `packages/contracts` on `refactor/api` has `entitlements`, `entitlementsNotReady` and `accessOf(...).hasFeature(key)`). The web's own copy of `packages/contracts/src/me-permissions.ts` on `refactor/web` does not have those fields yet, so syncing it is still to do. Until then the gate cannot know in advance and the server's 403 must be handled after the fact. Scheme edits do not need the feature.
9. **Principal/insights page** (`insights/grades`) still calls `useGrades({ classSubjectId, termId })`, which the new `GET /grades` rejects. It should read the sheet detail (view only) or `GET /grades` with `classId`/`subjectId`.
10. **Student and guardian views** still use the removed `/grades/me` (via `use-student-portal.ts`) and `/grades/my-children`. Use `GET /grades` (plus `studentId` for a guardian); the server already returns only published or locked rows to them.
11. **Report cards** (not rechecked in this pass): the claim that cards use only published/locked sheets, and that a card goes stale after a reopen, came from the November review and was **not verified** against the report-cards source. Treat it as unconfirmed.

## 7. Backend questions B1 to B7 (status after reading the current source)

- **B1. Which terms can a sheet be opened for? Open (partly answered).** Confirmed: `GET /grades/sheets` uses `termId` if given, otherwise the term marked current, and returns an empty list if none is current. The sessions repository loads each session with its terms, so the web can take term ids from the sessions module, but the exact list response of `GET /sessions` was not read. Missing evidence: that response shape (or confirmation from the backend owner that it is the intended source of term ids).
- **B2. No OWN scope on the sheets list. Resolved from source.** `sheetsViewWhere` returns nothing for OWN and the sheet detail refuses it; the scope comment states that a student or guardian sees published results only. A teacher's "my sheets" list works through ASSIGNED. Only a product change would alter this.
- **B3. Are total/grade stored for draft sheets? Resolved.** Yes. On every score save, `SaveScoresUseCase` calls `evaluate` with the class level's current scale and writes `total`, `grade`, `remark` (and the CA/exam sums) to the student's row, but only when every part is entered (an absent part counts 0). Before that they are null. At publish, `recomputeSheet` regrades every row with the then-current scale and the scale used is frozen on the sheet. So a draft grade is provisional: it can change at publish if the scale was edited in between.
- **B4. `REQUIRE_APPROVAL` is a constant. Open (product/backend decision).** The code comment says it will become a school setting (`results.require_approval`) once the settings service has it. Nothing exposes it today; with it true, `can.publish` is false until the sheet is approved. Missing: a decision and a place to read the setting from, if it is to be configurable.
- **B5. Schemes response envelope. Resolved.** See section 3 (`levels[{level, usesDefault, scheme{id,name,total,components[{name,kind,maxScore,position}]}|null}]`), read from `ListSchemesUseCase`. The web type `SchemeLevel` matches it.
- **B6. Result row has no `classSubjectId`. Open (product decision).** Confirmed: the row carries `class{id,name}` and `subject{id,name,code}` only. A "go to sheet" link from a result would need either `classSubjectId` on the row or a lookup. Missing: whether such a link is wanted.
- **B7. Rank and `outOf` only after publish? Resolved, and the earlier assumption was wrong.** `position` and `outOf` (the number ranked) are recomputed and stored on **every score save**, including drafts, for students on the class list who have a total; students without a total, and students no longer on the list, get null. Staff therefore see provisional positions in a draft sheet. Families only see them once the sheet is published, because the results list hides unpublished sheets from them.

## 8. Proposed implementation slices

1. **Contracts, service, hooks and pure helpers: done on `refactor/web` (web PR #72).** Not re-reviewed line by line here; its types were compared by reading against the shapes in section 3.
2. **Teacher sheet screen** (`teaching/grades`): pick class, subject and sheet; grid driven by `parts`; save and submit; actions from `can`; incomplete list.
3. **Approver and publisher screen** (`school/grades`): sheet list with status filter; approve, publish, lock and reopen with a reason.
4. **Student, guardian and principal views** on `GET /grades`, and removal of the old `grade.api.ts` calls.
5. **Grading setup tab** on scales and schemes (B5 is resolved); sync the web `packages/contracts` copy for `hasFeature("grading.custom")`.

Slices 2 to 5 are buildable on the confirmed contract. Open items that could still affect them: B1 (where term ids come from), B4 (if approval becomes a setting) and B6 (if a result-to-sheet link is wanted).
