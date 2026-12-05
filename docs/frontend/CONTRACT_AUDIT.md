# Web ↔ backend contract audit

Date: 2026-11-15. Branch: `refactor/web` after #24. Method: `tools/audit-web-endpoints.py` (run from the repo root with `python3 tools/audit-web-endpoints.py`) reads every `router.<method>("path")` the API mounts in `apps/api/src/routes/index.ts` and every `API.<method>(...)` / `apiCall({method, url})` in `apps/web/src`, and lists the web calls whose method + path has no backend route. Types and response shapes were read by hand for the features marked "read".

> **Reconciled 2026-12-05** against `refactor/api` at `c59a315` (and `refactor/web` at `30d70e1` for web claims). Sections dated 2026-11-15 to 2026-11-20 are kept as the record of that time; where a later fact replaces them, the line says "Update 2026-12-05". Backend availability and web adoption are stated separately.

> **Web state after the 2026-12-05 rebase onto `refactor/web` (`30d70e1`):** the per-feature table and the mismatch lists below are the 2026-11-15 counts and were **not re-run** (`tools/audit-web-endpoints.py` was not run for this docs update). Spot checks of the web source found: attendance is now on the class-register routes (web PR #91, `/attendance/classes/:id/register`, `POST /attendance/classes/:id`, `PUT /attendance/:id`, `/attendance/summary`); the bank list and account check use `/schools/banks` and `/schools/payment-setup/verify` (web PR #92); still on old paths: `/payments/initialize`, `/payments/verify/:ref`, `/payments/my-payments`, `POST /school/settings/letterhead`, `GET /grades/my-children`, and the `/super-admin/*` calls (stats, users, impersonate, activity, reset-admin-password).

## What this does and does not prove

- A matching method + path means the endpoint exists. It does not prove the request body or the response shape matches. Only `packages/contracts` has a test (`apps/api/tests/contracts/parity.test.ts`) that fails when a DTO and its contract disagree, and it covers about ten areas (auth, automation, message templates, provisioning, school settings, platform, report cards, /me permissions, errors).
- The script finds calls written as `API.x("...")` or `apiCall({ method, url })`. A call built another way (a helper, a computed URL) is not seen. Treat the list as a floor, not a complete list.
- No endpoint was called against a running backend. That is M7.

## Result by web feature (calls whose route exists / calls found)

| Feature | Match | State |
|---|---|---|
| auth | 11/11 | aligned |
| classes | 16/16 | aligned (path level) |
| plans | 9/9 | aligned, read (M3, M6c-2) |
| subscriptions | 20/20 | aligned, read (M6c-1, M6c-3) |
| staff | 10/10 | aligned, read (M6a) |
| user | 6/6 | aligned (path level) |
| feedback | 1/1 | list ok; see super-admin feedback |
| notifications | 4/5 | one path wrong |
| enrolment | 4/6 | two paths wrong (singular `/enrolment`) |
| guardians | 8/11 | three portal calls wrong |
| students | 7/10 | three calls wrong |
| school | 14/23 | `/schools/me/*` no longer exists |
| fees | 7/18 | eleven calls on removed routes |
| report-cards | 3/10 | seven calls on removed routes |
| attendance | 2/6 | four calls on removed routes |
| payments | 1/6 | five calls on removed routes |
| grades | 1/8 | seven calls on removed routes (backend is now sheet-based) |
| super-admin | 5/25 | most calls on removed `/super-admin/*` and old `/schools/*` admin routes |

## The mismatches, with the backend route that looks like the replacement

These are my reading of the route lists, not confirmed against use cases. Check each before changing.

- **enrolment:** `/enrolment/promote`, `/enrolment/promotion-preview` -> `/enrolments/promote`, `/enrolments/promotion-preview` (plural; a one-word fix).
- **notifications:** `PATCH /notifications/:id/read` -> `PATCH /notifications/me/:id/read`.
- **school (tenant):** `/schools/me`, `/me/dashboard`, `/me/documents`, `/me/setup-checklist`, `/me/logo`, `/me/payment-setup` -> same paths without `/me` (`GET|PUT /schools`, `/schools/dashboard`, ...). `POST /school/settings/letterhead` had no route on 2026-11-15; since backend PR #53 (2026-12-02) `POST /school-settings/letterhead` exists (multipart field `letterhead`, PNG/JPEG/WebP, 5 MB, needs `school_settings.manage` and plan feature `report_cards.letterhead`). `/school-settings/signature` and `/stamp` also exist.
- **students:** `DELETE /students/:id` -> `POST /students/:id/deactivate`; `/students/batch` and `/students/bulk-create` -> `/students/import/preview` + `/students/import`.
- **attendance:** `POST /attendance`, `/attendance/bulk` -> `POST /attendance/classes/:id` (take a register) with `GET /attendance/classes/:id/register` and `/summary`; `PUT /attendance/:id` to correct one; `/attendance/me` and `/attendance/summary/:id` have no direct route.
- **grades:** `/grades/config` and `/grades` writes -> the sheet workflow: `/grades/sheets`, `PUT /grades/sheets/:id/scores`, then submit / approve / lock / publish / reopen; scales and schemes under `/grades/scales` and `/grades/schemes`. This is a redesign of the teacher grading screens, not a rename.
- **fees:** `/fees/invoices/my-children` -> `/fees/my/children` and `/fees/my/invoices`; `POST /fees/invoices/bulk|class|copy-from-class` -> `/fees/invoices/generate` + `/issue`; `/fees/invoices/:id/record-payment` -> `POST /payments`; `PATCH .../waive` -> `/fees/adjustments`; invoice-items and defaulters have no direct route.
- **payments:** `/payments/initialize` -> `/payments/online/initialize`; `/payments/verify/:ref` -> `/payments/online/verify/:ref`; `/payments/my-payments` -> `/payments/my`; `/payments/banks` and `/payments/verify-bank-account` moved to the schools module: `GET /schools/banks` and `POST /schools/payment-setup/verify` (backend PR #47, merged to `refactor/api`).
- **report-cards:** `POST /report-cards` and `/bulk` -> `POST /report-cards/generate`; `PUT /report-cards/:id` -> `PUT /report-cards/:id/remarks`; `/:id/send` -> `/publish`; bulk status -> `/class-pdf/status/:id`; `/me`, `/my-children` have no route.
- **guardians (portal):** attendance, fees and grades "my-children" calls -> `/fees/my/children` exists; attendance and grades equivalents are not in the route list.
- **super-admin:** old admin calls on `/schools/:id/{approve,reject,suspend,verify,documents}` and `POST /schools` -> the same under `/platform/schools/...` (the backend list has `reactivate` too). `/super-admin/schools/:id/impersonate` -> `/platform/schools/:id/impersonate`. `/super-admin/schools/:id/reset-admin-password` -> `POST /users/schools/:id/admin/reset-password`. `/super-admin/stats` -> `/platform/schools/overview` and `/platform/subscriptions/stats` (shape differs). `/super-admin/users` -> `GET /users` (merged 2026-12-02, #52); `DELETE /super-admin/users/:id` has no backend equivalent (use `POST /users/:id/deactivate`). Activity feed: closest is `/platform/audit`. Feedback admin: `PUT /feedback/:id` -> `PATCH /feedback/:id/respond` and `/status`; the list call's URL is `"feedback"` with no leading slash (works, but fix). Platform logo upload: `POST` and `DELETE /logo` exist in the platform-settings router (mounted at `/platform/settings`); its permission guard is **unconfirmed** (not read for this audit).

## Backend modules with no web screen yet

branches, expenses, vendors, budgets, recurring-expenses, payroll (and transfers), my/payslips, finance (ledger, settings, reconciliation, settlements, reports), automations, message-templates, audit (school), platform webhooks. These are built and waiting for the UI. `branches` matters first because staff assignment needs a branches list.

## Status after the path corrections (2026-11-16)

Fixed (path confirmed against `refactor/api` routes and docs):
- enrolment: `/enrolments/promotion-preview`, `/enrolments/promote`. The promote body no longer sends `rows` (the strict DTO rejects it; the server works out who moves where, per `docs/backend/modules/enrolment.md`).
- school (tenant): `/schools`, `/schools/logo`, `/schools/documents`, `/schools/payment-setup`, `/schools/setup-checklist`, `/schools/dashboard`.
- platform school actions: list, detail, create, verify, reject, suspend, reactivate, documents, document approve/reject now use `/platform/schools/...`. Reject, suspend and document-reject bodies are `{ reason }` only (strict DTOs; the old `schoolId`/`documentId` extras would be rejected). The old "activate" (`/approve`) call became `/reactivate`; it is only used to reactivate a suspended school.
- The web school list used `GET /schools`, which matched the tenant route by accident; it now calls `/platform/schools`.

Still blocked or needing a contract review (not changed):
- `POST /platform/schools` requires an `admin` object (firstName, lastName, email); the create-school form has no admin fields yet.
- Impersonation is a one-time ticket flow in the backend (`POST /platform/schools/:id/impersonate`); the web expects `{ accessToken, school, admin }`. Left on its old path until the flow is reviewed.
- Reset admin password (`POST /users/schools/:id/admin/reset-password`), school activity feed (`/super-admin/.../activity`), `/super-admin/stats`, `/super-admin/users`, platform logo, letterhead upload: unchanged in the web as of 2026-11-16. Update 2026-12-05: backend routes now exist for the user list (`GET /users`), letterhead upload (`POST /school-settings/letterhead`), platform logo (`/platform/settings/logo`), stats (`GET /platform/schools/overview`, `GET /platform/subscriptions/stats`) and reset-password; the school activity feed has no confirmed equivalent (closest is `/platform/audit`). Web adoption is not done for these.
- Response shapes for the moved school and platform-school calls (`AdminSchoolResponseData`, `SchoolResponseData`, the promotion preview rows) are not verified against the backend mappers.
- Notifications read path and the feedback calls: confirmed routes exist but outside the requested scope; unchanged.
- Grades, attendance, report-cards: workflow changes. Payments and fees: separate contract reviews first. Teacher reassignment/handover and CSV export: outside M6b.

## Backend answers received (2026-11-20)

1. **Guardian/student attendance and grades:** no new `/my-children` or `/me` routes. Use `GET /guardians/me/children`, `GET /students/me`, `GET /attendance`, `GET /attendance/summary`, `GET /grades`, `GET /report-cards`. Attendance and grades support OWN scope for students and guardians; guardian grades and report cards are limited to published results.
2. **Platform users: RESOLVED on the backend (backend PR #52, merged into `refactor/api` on 2026-12-02, commit `abd173a`).** `GET /users` lists and searches every global account (platform realm only, permission `platform.users.view`, read-only). Query: `page` (1), `limit` (20, max 100), `search` (each word must match email, first or last name; max 100 characters, first 5 words used), `schoolId`, `isActive=true|false`, `platformMember=true|false`, `sort=createdAt|lastLoginAt|email` (default `createdAt`), `order=asc|desc` (default asc for email, else desc). Response is the standard paginated envelope: `data[]` items `{id, email, firstName, lastName, isActive, lastLoginAt, createdAt, schoolCount, platformMember: {id, status, roles[{id,name}]} | null}` and `meta {total, page, limit, totalPages, hasNext, hasPrev}`. There is no `role` or `schoolId` on a user (a person's role inside a school lives in that school and is not listed); `schoolCount` is only a count, filter with `?schoolId=`. Never returned: password hash, phone, IP, tokens. Errors: 400 invalid query, 401, 403 (missing `platform.users.view` or a school session). Also changed by #52: `GET /users/:id` (safe summary) now needs `platform.users.view` (was `platform.users.manage`); `POST /users/:id/deactivate`, `POST /users/:id/reactivate` and `POST /users/schools/:schoolId/admin/reset-password` stay on `platform.users.manage`. Types: `packages/contracts/src/platform-users.ts`; contract: `docs/api/contract-additions/platform-users.md`. No `DELETE` user route exists. **Web status:** not adopted. `apps/web` on `refactor/web` still calls `GET /super-admin/users` and `DELETE /super-admin/users/:id` (no matching backend route); moving the Users page to `GET /users` is still to do. (The 2026-11-20 answer said "does not exist, #52 open"; that is no longer true.)
3. **Payments bank list / account check: RESOLVED (backend PR #47, merged into `refactor/api`).** `GET /schools/banks` returns `[{name, code}]` (24 h cache, 60/min, needs `school.payments.manage` and a verified school). `POST /schools/payment-setup/verify` takes `{bankCode, accountNumber}` (strict, no password) and returns `{accountName, accountNameMatchesSchool}`; the account number is never echoed. Errors: 400 bank could not verify, 503 `BANK_LOOKUP_UNAVAILABLE` (safe to retry), 403 `SCHOOL_NOT_VERIFIED`, 429 (20/min). `POST /schools/payment-setup` is unchanged (`bankCode`, `accountNumber`, optional `password`, required when changing an existing account). The 24 h cache is in memory per API process. Rate limits are per user. **Web status:** moved to `/schools/banks` and `/schools/payment-setup/verify` on `refactor/web` (web PR #92, merged 2026-12-05); the verify response shape against the web types is **unconfirmed** (not re-checked here).
4. **Entitlements for non-billing roles: MERGED (in `refactor/api`: commit `01da47a`, titled "(#49)", merged through the merge commit for PR #57 on 2026-11-21).** `GET /users/me/permissions` now returns `entitlements: Record<string, boolean | {allowed, limit}> | null` (`null` in a platform session) and `entitlementsNotReady: string[] | null`. Yes/no features are booleans; limit/quota features are `{allowed, limit}` (`limit: null` = unlimited, `0` = not granted). Every known feature key is present, so a missing key is never "maybe". Read the caveats in `packages/contracts/src/me-permissions.ts`: `true` means "the server lets this school through", which is **not** always "the plan lists it" (a feature whose enforcement is WARN shows `true`); `false` means either the plan does not grant it (a gated route answers 403 `FEATURE_NOT_AVAILABLE`) or it is not switched on yet (listed in `entitlementsNotReady`; the server does not enforce those, so do not read `false` as a 403, just do not offer the feature). No usage counts, prices, plan names or billing state. The contracts package also gained `accessOf(...).hasFeature(key)`. **Web status (checked on `refactor/web` at `30d70e1`):** the web's own copy of `packages/contracts` has no `entitlements` or `entitlementsNotReady` fields yet and `useEntitlement` still treats "unknown" as "show the screen, the API enforces". Adopting the merged contract is a separate small change (sync contracts, wire `hasFeature`, handle `entitlementsNotReady`).
5. **Payments and fees:** backend routes exist for fee structures, invoices, adjustments, instalments, payments, refunds, receipts and guardian payment workflows. Contract review comes first; do not assume shapes.
6. **Grades, attendance, report cards:** workflows exist (registers, summaries, grade sheets, score entry, approval, publication, report cards). Frontend workflow alignment against the existing APIs.

Order of work agreed: attendance, grades and report-card workflows; payments/fees contract review; as of 2026-12-05 the platform-user list is available on the backend (#52, merged 2026-12-02) and still to adopt in the web; bank lookup is available (#47) and adopted in the web (web #92); entitlements is merged on the backend (#49) and not yet adopted in the web. Separate reviewable PRs, typecheck + tests for each.

## Open backend decisions

Items 1 and 2 are resolved (assignable roles and branches). Items 3 to 6 below were answered on 2026-11-20 (see above); no backend decision from that list is still open. Platform-user listing/search is merged (backend PR #52, 2026-12-02; see answer 2). Bank lookup / account verification is available (backend PR #47) and the `entitlements` response extension is merged (backend PR #49). What remains is web adoption of the user list and of the entitlements fields.

1. ~~Assignable roles for invites~~ Resolved: `GET /staff/assignable-roles` (`staff.manage`; returns only roles the caller may grant). Do not use `GET /roles` for the picker.
2. ~~Branches list permission~~ Resolved: `GET /staff/assignable-branches` (`staff.manage`; active branches in the caller's scope). Show the picker only when `branches.schoolHasSeveral` in `/users/me/permissions`.
3. **Attendance and grades for guardians/students:** `my-children` / `me` equivalents are missing; are they planned or should those screens use the generic endpoints?
4. ~~`/super-admin/users`~~ Resolved: `GET /users` (list/search, `platform.users.view`), `GET /users/:id`, `POST /users/:id/deactivate|reactivate`. The web Users page is still on the old path.
5. **Payment helpers:** `/payments/banks` and `/verify-bank-account` (used for school payout setup). Now `GET /schools/banks` and `POST /schools/payment-setup/verify` (#47).
6. **Entitlements for non-billing roles** (merged, backend PR #49; web adoption pending). REM-062 (limit 0 shown as granted publicly): `plan-entitlement.service.ts` now shows a limit of 0 as not granted, but `docs/backend/modules/plans.md` still describes a mismatch and the remediation register was not re-read, so this is unconfirmed. Lapsed non-public plan restore: not re-checked.

## Mobile readiness

- Backend is a single REST API with permissions in `/me`; a mobile app can reuse it.
- Auth today is cookie-based through the web's same-origin proxy. Mobile needs a bearer-token path (login returns tokens in the body, refresh endpoint accepting a token). Not built.
- Shareable code currently inside `apps/web` that a mobile app would want in `packages/`: permission checks (`lib/use-access.ts`, `lib/route-access.ts`), money formatting and plan/billing helpers (`features/plans/lib`, `features/subscriptions/lib`), API error handling (`lib/api/api-error.ts`), and the response types in each `features/*/types`. Only a subset of types is in `packages/contracts` today.
- Suggested order: align web features to the backend (above), then move types + pure helpers into `packages/contracts` (or a sibling `packages/core`) with parity tests, then add bearer auth, then start `apps/mobile`.

## Suggested next steps

1. Quick wins in one PR (path fixes only): enrolment plural, notifications read, school `/me` removal, feedback URL and respond/status, `/platform/schools/*` for the super-admin school actions.
2. Per feature, read use cases and DTOs, then rewrite: students, attendance, report-cards, fees, payments, grades (largest), guardian portal, super-admin dashboard/users.
3. Extend `packages/contracts` + parity tests feature by feature as each is aligned.
