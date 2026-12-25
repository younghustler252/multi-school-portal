# 02 — Frontend Audit (apps/web)

| | |
|---|---|
| Revision | 2 (supersedes the first version that was shared in chat; that version was never committed) |
| Repository | `younghustler252/multi-school-portal` |
| Branch audited | `refactor/modules` at `fadad1b` (2026-12-06, "Merge pull request #94 from younghustler252/reconcile/api-web-into-modules") |
| Report branch | `audit/frontend-report`, created from that commit |
| Audit date | 2026-12-07 |
| Mode | Read-only. Only this file was added. No application code, backend route, frontend service, schema, migration or config was changed. |

**Evidence labels**
- **CONFIRMED** — I ran it, or read the exact source lines (paths given).
- **SUSPECTED** — follows from what I read, but I did not prove it end to end.
- **UNVERIFIED** — not checked. Listed so nobody assumes it is fine.

**Static vs runtime.** "Static" means I compared source code to source code. "Runtime" means a request was sent to a running backend. **No runtime check of any kind was done in this audit.** Every "expected 404" below is a prediction from reading `apps/api/src/app.ts` and the route files.

---

## 0. What changed since the first version

1. **Priorities redone** against the repo's own severity definitions (section 2). The first version put three route-mismatch areas at P0. That was wrong under those definitions. There is now **no P0 and no P1** (section 10).
2. **All 39 flagged calls are listed one by one** with method, path as written, `file:line`, UI consumer, backend comparison, and separate static and runtime columns (section 5).
3. **False-positive review added** (section 6). One flagged call is a false positive.
4. **Separate list of endpoints whose paths match but whose contracts are unverified** (section 7).
5. **One table of affected workflows**: what the user is meant to do, and what is available today (section 8).
6. **Test, lint and CI evidence is reproduced as measured**, with an explicit statement of what it does not prove (section 4).
7. **Report Cards product review removed from this document** and fenced off (section 11). Report-card calls appear only as endpoint rows.
8. **Corrections to errors in the first version:**
   - It said `studentApi.remove`, `studentApi.bulkCreate` and `notificationApi.markRead` had no callers. I had searched for the wrong function names. The real ones are `studentApi.deactivate` (U26), `studentApi.importRows` (U27) and `notificationApi.markAsRead` (U28), and **all three have live UI callers**. `schoolSettingsApi.uploadLetterhead` (U29) also has a live caller, which the first version listed as "not traced".
   - It described the first-pass count as "36 plus 3 literal-versus-parameter clashes". That used a loose matcher that wrongly "matched" `GET /report-cards/bulk-status/:id` to a different route. The count is now exact (section 6).
   - It listed some "missing screens" as suspected without evidence. Those were removed; the only "no screen" claims left are backed by a search for callers (section 12).

---

## 1. Summary

- **Build health (measured):** typecheck has 0 errors; 357 of 357 unit tests pass; lint has 0 errors and 62 warnings. These are unit-level results and say nothing about whether features work against the backend (section 4).
- **The frontend and backend routes have drifted.** The repo's own tool, `tools/audit-web-endpoints.py`, reports 209 web call sites and 469 backend routes. It flags 40 entries; I independently confirm **39 flagged calls: 38 static route mismatches and 1 false positive** (`GET feedback`); the 40th, `POST /grades/sheets/{}/{}`, is the script's known false positive and is not counted.
- **Of the 38 static mismatches, 31 are reached from a page and 7 are not** (their hook or service function has no caller). Section 5 gives each one.
- **Affected user workflows:** 24 are listed in section 8. The largest groups are grade entry and publishing, manual fee payment and defaulters, report-card generation endpoints, and the platform-owner dashboard.
- **No security or data-integrity defect was identified in the frontend.** Nothing here meets P0 or P1. Authorization testing was not part of this audit, so that is "none found", not "none exist".
- **CI does not stop a bad web change.** The web job has `continue-on-error: true`, and the endpoint comparison is not in CI. That is why 38 dead calls went unnoticed (F06, F08).

---

## 2. Severity definitions used

Taken from the repo's own register, `docs/backend/BACKEND_REMEDIATION_REGISTER.md`, "Prioritization" section. I found no separate frontend severity document, so I applied these.

| Level | Definition (from the register) |
|---|---|
| P0 — Critical | confirmed cross-tenant exposure, privilege escalation, data corruption or production outage |
| P1 — High | confirmed privacy/authorization defect, material integrity risk, or blocking migration defect |
| P2 — Medium | unsupported permission contract, inconsistent business behavior, or missing safeguards/tests with plausible impact |
| P3 — Low | maintainability, documentation or lower-impact consistency improvement |

**How I applied them.** A frontend route that does not match a backend route is, on its own, not P0 or P1: it exposes no data, escalates no privilege and corrupts nothing. A screen that offers an action which cannot work is "inconsistent business behavior", so **P2**. The definitions have no category for "a core workflow is unavailable". I therefore added a separate column, **Release impact**, in section 10, so the product owner can decide whether any P2 workflow is a launch blocker without the severity label being inflated. Priorities may change after runtime reproduction, as the register itself says.

---

## 3. Scope, method and limits

### What I did
| Step | Method |
|---|---|
| Checkout | Clone, `git fetch`, read `refactor/modules` at `fadad1b`. `npm ci --ignore-scripts` in a scratch clone. |
| Build checks | `npm run typecheck:web`, `npm run test:web`, `npm run lint:web` |
| Backend routes | Read `apps/api/src/routes/index.ts` (mounts) and each mounted router file. 469 routes by the repo tool; my own extractor found the same set plus permission and validation details. |
| Frontend calls | Two extractors: the repo's `tools/audit-web-endpoints.py` (209 call sites, includes `apiCall({...})`) and my own (152 `API.x("...")` sites). Every mismatch from mine is in the repo tool's list. Results agree. |
| Consumers | For each flagged call I followed the service function to its hook, component and page by searching for the symbol names, up to five levels. This is a name search, not a type-aware trace. |
| Workflows | Read the affected pages and components. |

### What I did not do
- **No backend was run and no request was sent.** Runtime results are unverified.
- **`next build` was not run.** The repo notes it needs Google Fonts.
- **No backend or API test was run**, including the database tests the backlog says already fail.
- **Request bodies, query parameters, response shapes, error envelopes, pagination and permission requirements were not compared** for any endpoint (section 7).
- **Calls through helpers other than `paged()` are not covered.** I found four `paged(url)` sites; all four match backend routes. I did not search for other wrapper patterns.
- **Page consumers come from a name search.** A component may be imported but not rendered, or hidden behind a condition. "Reached from page" means "imported by", not "visible".
- **Menu visibility of each page** was not checked individually.
- **No browser testing**; visual UX was not examined.
- **Frontend permission keys** (`route-access.ts`) were not compared against the backend's seeded permissions, apart from the one observation in section 9.

---

## 4. Test, lint and CI evidence (as measured)

All commands were run on `refactor/modules` at `fadad1b`, scratch clone, Node v22.23.5, on 2026-12-07.

| Check | Command | Result, exactly as printed |
|---|---|---|
| Typecheck | `npm run typecheck:web` (`tsc --noEmit`) | no output; exit code 0 |
| Unit tests | `npm run test:web` (vitest v4.1.12, environment `node`) | `Test Files  34 passed (34)`, `Tests  357 passed (357)`, `Duration  5.46s` |
| Lint | `npm run lint:web` (`eslint`) | `✖ 62 problems (0 errors, 62 warnings)` |
| Skipped tests | same run | none reported |
| `next build` | not run | unverified |
| API tests | not run | unverified |

**CI configuration** (`.github/workflows/ci.yml`, read, not executed): the `web` job has `continue-on-error: true` at line 39, with a comment saying it is report-only until the web app is up to date with the API. Its steps (lines 46–49) are test, typecheck, lint and build. The endpoint comparison script is not among those steps. **CONFIRMED by reading.** I did not look at actual CI run history.

**What these results do and do not show**
- They show that the web code compiles, that 357 unit tests of pure logic pass, and that lint has no errors.
- They do **not** show that any screen works against the backend. The 357 tests run in plain Node (`apps/web/vitest.config.mts`): there are no component tests, no page tests, no end-to-end tests, and `msw` is installed but not imported anywhere in `tests/` or `src/` (searched). The 38 mismatches below exist while all 357 tests pass.
- The tests cover areas such as auth store, session reducer, refresh rules, route access, nav model, money, attendance maths, plan entitlements. I did not review the test bodies for quality.

---

## 5. Register of the 39 flagged calls

**Summary:** 39 call sites flagged → **38 confirmed static mismatches** (37 distinct method-and-path pairs; `POST /super-admin/schools/:id/impersonate` appears in two service files) + **1 false positive** (U38). Runtime result is unverified for all.

Columns: *Source* is `file:line` under `apps/web/src/`. *UI consumer* is `symbol` in file → page URL (page folders with parentheses are route groups and are dropped from the URL; admin-host pages are shown by their path). "No page reaches it" means the hook or service function has no importer that leads to a `page.tsx`. *Backend comparison* gives the nearest existing route(s) found in the backend route files, with the permission the backend asks for. Whether the replacement does the same job is **unverified** unless stated otherwise; the "replacement" idea mostly comes from the repo's `docs/frontend/CONTRACT_AUDIT.md` and my reading of the route list.


### A. Grades

| ID | Frontend call (as written in source) | Source | UI consumer (hook / component → page URL) | Backend comparison | Static result | Runtime result |
|---|---|---|---|---|---|---|
| U01 | `POST /grades` | `features/grades/services/grade.api.ts:29` | **None found** (service function has no caller) | **Removed; replaced by sheet workflow.** `PUT /grades/sheets/:id/scores` (grades/grades-sheets.routes.ts; needs grades.enter). Sheet is per class-subject; one-score create no longer exists. Semantics unverified. | **Confirmed mismatch** | 404 `ROUTE_NOT_FOUND` expected from `app.ts` handler. **Not observed (no backend run).** |
| U02 | `POST /grades/bulk` | `features/grades/services/grade.api.ts:32` | `useBulkEnterGrades` in `use-grades.ts` → `/school/grades`, `/teaching/grades` | **Removed; replaced by sheet workflow.** `PUT /grades/sheets/:id/scores` (grades/grades-sheets.routes.ts; needs grades.enter). Bulk entry maps to saving sheet scores. Request shape differs (unverified). | **Confirmed mismatch** | 404 `ROUTE_NOT_FOUND` expected from `app.ts` handler. **Not observed (no backend run).** |
| U03 | `PUT /grades/${id}` | `features/grades/services/grade.api.ts:35` | `useUpdateGrade` in `use-grades.ts` → no page reaches it | **Removed; replaced by sheet workflow.** `PUT /grades/sheets/:id/scores` (grades/grades-sheets.routes.ts; needs grades.enter). No per-grade-id update route. | **Confirmed mismatch** | 404 `ROUTE_NOT_FOUND` expected from `app.ts` handler. **Not observed (no backend run).** |
| U04 | `POST /grades/publish` | `features/grades/services/grade.api.ts:38` | `usePublishGrades` in `use-grades.ts` → `/school/grades`, `/teaching/grades` | **Moved.** `POST /grades/sheets/:id/publish` (grades/grades-sheets.routes.ts; needs grades.publish). Publish is per sheet, after submit/approve. | **Confirmed mismatch** | 404 `ROUTE_NOT_FOUND` expected from `app.ts` handler. **Not observed (no backend run).** |
| U05 | `GET /grades/config` | `features/grades/services/grade.api.ts:41` | `useGradingConfig` in `use-grades.ts` → `/school/settings` | **Moved.** `GET /grades/scales` (grades/grades-setup.routes.ts; needs grades.view); `GET /grades/schemes` (grades/grades-setup.routes.ts; needs grades.view). Scales and schemes are separate, keyed by level. | **Confirmed mismatch** | 404 `ROUTE_NOT_FOUND` expected from `app.ts` handler. **Not observed (no backend run).** |
| U06 | `PUT /grades/config` | `features/grades/services/grade.api.ts:47` | `useUpdateGradingConfig` in `use-grades.ts` → `/school/settings` | **Moved.** `PUT /grades/scales/:id` (grades/grades-setup.routes.ts; needs grades.config); `PUT /grades/schemes/:id` (grades/grades-setup.routes.ts; needs grades.config). Keyed by level; one call per level. | **Confirmed mismatch** | 404 `ROUTE_NOT_FOUND` expected from `app.ts` handler. **Not observed (no backend run).** |
| U07 | `GET /grades/me` | `features/grades/services/grade.api.ts:44` | `useMyGrades` in `use-student-portal.ts` → `/learning/dashboard`, `/learning/grades` | **No dedicated route.** `GET /grades` (grades/grades-sheets.routes.ts; needs grades.view). `GET /grades` exists. Whether it returns a student their own grades is NOT verified. | **Confirmed mismatch** | 404 `ROUTE_NOT_FOUND` expected from `app.ts` handler. **Not observed (no backend run).** |
| U08 | `GET /grades/my-children` | `features/guardians/services/guardian-portal.api.ts:17` | `useMyChildrenGrades` in `use-guardian-portal.ts` → `/family/children/[id]` | **No dedicated route.** `GET /grades` (grades/grades-sheets.routes.ts; needs grades.view). Same as above, for a guardian. Not verified. | **Confirmed mismatch** | 404 `ROUTE_NOT_FOUND` expected from `app.ts` handler. **Not observed (no backend run).** |

### B. Fees

| ID | Frontend call (as written in source) | Source | UI consumer (hook / component → page URL) | Backend comparison | Static result | Runtime result |
|---|---|---|---|---|---|---|
| U09 | `POST /fees/invoices/bulk` | `features/fees/services/fee.api.ts:52` | `useBulkCreateInvoices` in `use-fees.ts` → no page reaches it | **Removed.** `POST /fees/invoices/generate` (fees/fee-invoice.routes.ts; needs fees.invoices.create); `POST /fees/invoices/issue` (fees/fee-invoice.routes.ts; needs fees.invoices.issue). Generate then issue. Semantics unverified. | **Confirmed mismatch** | 404 `ROUTE_NOT_FOUND` expected from `app.ts` handler. **Not observed (no backend run).** |
| U10 | `POST /fees/invoices/class` | `features/fees/services/fee.api.ts:57` | `InvoiceClassDialog` in `invoice-class-dialog.tsx`; `useInvoiceClass` in `use-fees.ts` → `/school/fees` | **Removed.** `POST /fees/invoices/generate` (fees/fee-invoice.routes.ts; needs fees.invoices.create); `POST /fees/invoices/issue` (fees/fee-invoice.routes.ts; needs fees.invoices.issue). Same as above. | **Confirmed mismatch** | 404 `ROUTE_NOT_FOUND` expected from `app.ts` handler. **Not observed (no backend run).** |
| U11 | `POST /fees/invoices/copy-from-class` | `features/fees/services/fee.api.ts:60` | `useCopyInvoiceFromClass` in `use-fees.ts` → `/school/students/[id]` | **Removed.** `POST /fees/invoices/generate` (fees/fee-invoice.routes.ts; needs fees.invoices.create). Closest route; "copy" behaviour unverified. | **Confirmed mismatch** | 404 `ROUTE_NOT_FOUND` expected from `app.ts` handler. **Not observed (no backend run).** |
| U12 | `PUT /fees/invoice-items/${itemId}` | `features/fees/services/fee.api.ts:75` | `useUpdateInvoiceItem` in `use-fees.ts` → no page reaches it | **No equivalent route.** `PUT /fees/invoices/:id` (fees/fee-invoice.routes.ts; needs fees.invoices.create). No invoice-item routes exist. Nearest is whole-invoice update. | **Confirmed mismatch** | 404 `ROUTE_NOT_FOUND` expected from `app.ts` handler. **Not observed (no backend run).** |
| U13 | `DELETE /fees/invoice-items/${itemId}` | `features/fees/services/fee.api.ts:80` | `useRemoveInvoiceItem` in `use-fees.ts` → no page reaches it | **No equivalent route.** none found. No invoice-item routes exist. | **Confirmed mismatch** | 404 `ROUTE_NOT_FOUND` expected from `app.ts` handler. **Not observed (no backend run).** |
| U14 | `POST /fees/invoices/${invoiceId}/record-payment` | `features/fees/services/fee.api.ts:89` | `useRecordPayment` in `use-fees.ts` → `/school/fees/[id]`, `/school/fees` | **Moved.** `POST /payments` (payments/payment.routes.ts; needs payments.record). Manual payment now recorded on the payments module (needs `payments.record`). | **Confirmed mismatch** | 404 `ROUTE_NOT_FOUND` expected from `app.ts` handler. **Not observed (no backend run).** |
| U15 | `PATCH /fees/invoices/${id}/waive` | `features/fees/services/fee.api.ts:97` | `WaiveInvoiceDialog` in `waive-invoice-dialog.tsx`; `useWaiveInvoice` in `use-fees.ts` → `/school/fees/[id]`, `/school/fees` | **Replaced.** `POST /fees/adjustments` (fees/fee-adjustment.routes.ts; needs fees.adjustments.request); `POST /fees/invoices/:id/void` (fees/fee-invoice.routes.ts; needs fees.invoices.void). Waiver is likely an adjustment needing approval (`/fees/adjustments/:id/approve`). Unverified. | **Confirmed mismatch** | 404 `ROUTE_NOT_FOUND` expected from `app.ts` handler. **Not observed (no backend run).** |
| U16 | `GET /fees/defaulters` | `features/fees/services/fee.api.ts:110` | `useDefaulters` in `use-fees.ts` → `/finance/dashboard`, `/school/fees` | **Moved.** `GET /fees/reports/defaulters` (fees/fee-report.routes.ts; needs fees.reports.view). Same data, new path. Query params unverified. | **Confirmed mismatch** | 404 `ROUTE_NOT_FOUND` expected from `app.ts` handler. **Not observed (no backend run).** |
| U17 | `POST /fees/defaulters/ping` | `features/fees/services/fee.api.ts:116` | `usePingDefaulters` in `use-fees.ts` → `/school/fees` | **No equivalent route.** none found. No reminder-sending route in fees. Not found elsewhere in route list. | **Confirmed mismatch** | 404 `ROUTE_NOT_FOUND` expected from `app.ts` handler. **Not observed (no backend run).** |

### C. Report cards (endpoint level only)

| ID | Frontend call (as written in source) | Source | UI consumer (hook / component → page URL) | Backend comparison | Static result | Runtime result |
|---|---|---|---|---|---|---|
| U18 | `POST /report-cards` | `features/report-cards/services/report-card.api.ts:23` | `useGenerateReportCard` in `use-report-cards.ts` → no page reaches it | **Renamed.** `POST /report-cards/generate` (report-cards/report-card.routes.ts; needs report_cards.generate). | **Confirmed mismatch** | 404 `ROUTE_NOT_FOUND` expected from `app.ts` handler. **Not observed (no backend run).** |
| U19 | `POST /report-cards/bulk` | `features/report-cards/services/report-card.api.ts:26` | `useBulkGenerateReportCards` in `use-report-cards.ts` → `/school/report-cards` | **Renamed / replaced.** `POST /report-cards/generate` (report-cards/report-card.routes.ts; needs report_cards.generate); `GET /report-cards/class-pdf` (report-cards/report-card.routes.ts; needs report_cards.view). Bulk PDF is a separate job route. Unverified how bulk generate maps. | **Confirmed mismatch** | 404 `ROUTE_NOT_FOUND` expected from `app.ts` handler. **Not observed (no backend run).** |
| U20 | `GET /report-cards/bulk-status/${jobId}` | `features/report-cards/services/report-card.api.ts:29` | `useBulkGenerateJobStatus` in `use-report-cards.ts` → `/school/report-cards` | **Renamed.** `GET /report-cards/class-pdf/status/:id` (report-cards/report-card.routes.ts; needs report_cards.view). Status of the class PDF job. | **Confirmed mismatch** | 404 `ROUTE_NOT_FOUND` expected from `app.ts` handler. **Not observed (no backend run).** |
| U21 | `PUT /report-cards/${id}` | `features/report-cards/services/report-card.api.ts:32` | `useUpdateReportCard` in `use-report-cards.ts` → `/teaching/report-cards` | **Renamed.** `PUT /report-cards/:id/remarks` (report-cards/report-card.routes.ts; needs report_cards.generate, report_cards.principal_remark). Only remarks can be edited. | **Confirmed mismatch** | 404 `ROUTE_NOT_FOUND` expected from `app.ts` handler. **Not observed (no backend run).** |
| U22 | `POST /report-cards/${id}/send` | `features/report-cards/services/report-card.api.ts:38` | `useSendReportCard` in `use-report-cards.ts` → `/school/report-cards` | **Replaced.** `POST /report-cards/publish` (report-cards/report-card.routes.ts; needs report_cards.publish). Publish is bulk, not per card. | **Confirmed mismatch** | 404 `ROUTE_NOT_FOUND` expected from `app.ts` handler. **Not observed (no backend run).** |
| U23 | `GET /report-cards/me` | `features/report-cards/services/report-card.api.ts:42` | `useMyReportCards` in `use-report-card-portal.ts` → `/family/report-cards` | **No dedicated route; path shadowed by `/:id`.** `GET /report-cards/:id` (report-cards/report-card.routes.ts; needs report_cards.view). `me` is read as an id by `GET /report-cards/:id`. Result unverified (validation / 4xx). | **Confirmed mismatch** | Not a clean 404: request reaches `GET /report-cards/:id` with id=`me`. Outcome unverified. |
| U24 | `GET /report-cards/my-children` | `features/report-cards/services/report-card.api.ts:45` | `useMyChildrenReportCards` in `use-report-card-portal.ts` → `/family/children/[id]` | **No dedicated route; path shadowed by `/:id`.** `GET /report-cards/:id` (report-cards/report-card.routes.ts; needs report_cards.view). Same. | **Confirmed mismatch** | Not a clean 404: request reaches `GET /report-cards/:id` with id=`me`. Outcome unverified. |

### D. Students, notifications, school settings

| ID | Frontend call (as written in source) | Source | UI consumer (hook / component → page URL) | Backend comparison | Static result | Runtime result |
|---|---|---|---|---|---|---|
| U25 | `POST /students/batch` | `features/students/services/student.api.ts:43` | `useStudentsBatch` in `use-students.ts` → `/school/report-cards`, `/teaching/report-cards` | **No equivalent route.** `GET /students/lookup` (students/student.routes.ts; needs students.lookup). `/students/lookup` exists; its inputs/outputs unverified. | **Confirmed mismatch** | 404 `ROUTE_NOT_FOUND` expected from `app.ts` handler. **Not observed (no backend run).** |
| U26 | `DELETE /students/${id}` | `features/students/services/student.api.ts:54` | `useDeactivateStudent` in `use-students.ts` → `/school/students/[id]` | **Replaced.** `POST /students/:id/deactivate` (students/student.routes.ts; needs students.manage). Method and path differ. No DELETE exists on `/students/:id`. | **Confirmed mismatch** | 404 `ROUTE_NOT_FOUND` expected from `app.ts` handler. **Not observed (no backend run).** |
| U27 | `POST /students/bulk-create` | `features/students/services/student.api.ts:94` | `QuickEntryGrid` in `quick-entry-grid.tsx` → `/school/students`, `/onboarding/setup` | **Replaced.** `POST /students/import/preview` (students/student.routes.ts; needs students.import); `POST /students/import` (students/student.routes.ts; needs students.import). Two-step CSV import. | **Confirmed mismatch** | 404 `ROUTE_NOT_FOUND` expected from `app.ts` handler. **Not observed (no backend run).** |
| U28 | `PATCH /notifications/${id}/read` | `features/notifications/services/notification.api.ts:30` | `useMarkAsRead` in `use-notification-inbox.ts` → `/family/notifications`, `/school/notifications`, `/teaching/notifications` | **Moved.** `PATCH /notifications/me/:id/read` (notifications/notification.routes.ts; needs auth only). Recipient id is under `/me/`. | **Confirmed mismatch** | 404 `ROUTE_NOT_FOUND` expected from `app.ts` handler. **Not observed (no backend run).** |
| U29 | `POST /school/settings/letterhead` | `features/school/services/school-settings.api.ts:53` | `ReportCardTemplateTab` in `report-card-template-tab.tsx` → `/school/settings` | **Moved.** `POST /school-settings/letterhead` (school-settings/school-settings.routes.ts; needs school_settings.manage). Prefix is `/school-settings`. Field name `letterhead` matches the backend contract file. | **Confirmed mismatch** | 404 `ROUTE_NOT_FOUND` expected from `app.ts` handler. **Not observed (no backend run).** |

### E. Super admin and feedback

| ID | Frontend call (as written in source) | Source | UI consumer (hook / component → page URL) | Backend comparison | Static result | Runtime result |
|---|---|---|---|---|---|---|
| U30 | `GET /super-admin/stats` | `features/super-admin/services/super-admin.api.ts:8` | `usePlatformStats` in `use-super-admin.ts` → `/dashboard` | **No confirmed equivalent.** `GET /platform/subscriptions/stats` (subscriptions/billing.platform.routes.ts; needs platform.subscriptions.view); `GET /platform/schools/overview` (school/school.platform.routes.ts; needs platform.overview.view). Possible sources of dashboard numbers. Unverified. | **Confirmed mismatch** | 404 `ROUTE_NOT_FOUND` expected from `app.ts` handler. **Not observed (no backend run).** |
| U31 | `GET /super-admin/stats/mrr-trend` | `features/super-admin/services/super-admin.api.ts:11` | `usePlatformMrrTrend` in `use-super-admin.ts` → `/dashboard` | **No equivalent route found.** none found. Nothing in the route list returns an MRR trend. | **Confirmed mismatch** | 404 `ROUTE_NOT_FOUND` expected from `app.ts` handler. **Not observed (no backend run).** |
| U32 | `GET /super-admin/users` | `features/super-admin/services/super-admin.api.ts:14` | `usePlatformUsers` in `use-super-admin.ts` → `/users` | **Moved.** `GET /users` (user/user.routes.ts; needs platform.users.view). Needs `platform.users.view`; frontend guard asks `platform.users.manage`. | **Confirmed mismatch** | 404 `ROUTE_NOT_FOUND` expected from `app.ts` handler. **Not observed (no backend run).** |
| U33 | `DELETE /super-admin/users/${userId}` | `features/super-admin/services/super-admin.api.ts:17` | `useDeactivatePlatformUser` in `use-super-admin.ts` → `/users` | **Replaced.** `POST /users/:id/deactivate` (user/user.routes.ts; needs platform.users.manage). | **Confirmed mismatch** | 404 `ROUTE_NOT_FOUND` expected from `app.ts` handler. **Not observed (no backend run).** |
| U34 | `POST /super-admin/schools/${schoolId}/impersonate` | `features/super-admin/services/school-management.api.ts:47` | **None found** (service function has no caller) | **Moved.** `POST /platform/schools/:id/impersonate` (school/school.platform.routes.ts; needs platform.schools.impersonate). Response shape differs between the two frontend copies (`redirectUrl` vs `accessToken`): unverified. | **Confirmed mismatch** | 404 `ROUTE_NOT_FOUND` expected from `app.ts` handler. **Not observed (no backend run).** |
| U35 | `POST /super-admin/schools/${schoolId}/impersonate` | `features/super-admin/services/super-admin.api.ts:20` | `ImpersonateButton` in `impersonate-button.tsx` → `/dashboard`, `/schools/[id]` | **Moved.** `POST /platform/schools/:id/impersonate` (school/school.platform.routes.ts; needs platform.schools.impersonate). Response shape differs between the two frontend copies (`redirectUrl` vs `accessToken`): unverified. | **Confirmed mismatch** | 404 `ROUTE_NOT_FOUND` expected from `app.ts` handler. **Not observed (no backend run).** |
| U36 | `GET /super-admin/schools/${schoolId}/activity` | `features/super-admin/services/school-management.api.ts:53` | `useSchoolActivity` in `use-school-management.ts` → `/schools/[id]` | **No confirmed equivalent.** `GET /platform/audit` (audit/audit.platform.routes.ts; needs platform.audit.view). `/platform/audit` exists; per-school filtering unverified. | **Confirmed mismatch** | 404 `ROUTE_NOT_FOUND` expected from `app.ts` handler. **Not observed (no backend run).** |
| U37 | `POST /super-admin/schools/${schoolId}/reset-admin-password` | `features/super-admin/services/school-management.api.ts:58` | `useResetAdminPassword` in `use-school-management.ts` → `/schools/[id]` | **Moved.** `POST /users/schools/:id/admin/reset-password` (user/user.routes.ts; needs platform.users.manage). | **Confirmed mismatch** | 404 `ROUTE_NOT_FOUND` expected from `app.ts` handler. **Not observed (no backend run).** |
| U38 | `GET feedback` | `features/super-admin/services/feedback-management.api.ts:7` | `useAdminFeedback` in `use-feedback-management.ts` → `/feedback` | **FALSE POSITIVE.** `GET /feedback` (feedback/feedback.routes.ts; needs platform.feedback.manage). Path has no leading slash; axios joins it to the base URL (tested, below). | **False positive** (path normalises to `/feedback`; route exists) | Not expected to fail from the path. Unverified. |
| U39 | `PUT /feedback/${id}` | `features/super-admin/services/feedback-management.api.ts:10` | `useUpdateFeedback` in `use-feedback-management.ts` → `/feedback` | **Replaced.** `PATCH /feedback/:id/status` (feedback/feedback.routes.ts; needs platform.feedback.manage); `PATCH /feedback/:id/respond` (feedback/feedback.routes.ts; needs platform.feedback.manage). Two separate routes. | **Confirmed mismatch** | 404 `ROUTE_NOT_FOUND` expected from `app.ts` handler. **Not observed (no backend run).** |

---

## 6. False-positive review

| Possible cause | What I checked | Result |
|---|---|---|
| Query strings in the path | Both extractors cut the path at `?` before comparing. I also searched for calls that put query text in the URL string. | No effect on the 39. |
| Template parameters (`${id}`) | Replaced each with a placeholder and compared segment by segment. I searched for templates with two variables in one segment or a variable that is a whole path segment. | None found. A literal segment never matched a parameter segment, except as described next. |
| Literal-versus-parameter clash | A literal frontend segment (such as `me`) can be accepted by a backend `:id` route. | **Found 2:** `GET /report-cards/me` (U23) and `GET /report-cards/my-children` (U24) are accepted by `GET /report-cards/:id`. They are still mismatches (no dedicated route) but would not return the "route not found" error. `bulk-status/:id` (U20) is not accepted by any route; the first version's loose matcher wrongly said it was. |
| Trailing slashes and case | `app.ts` sets no `strict routing` or `case sensitive routing`, so Express defaults apply (trailing slash ignored, case ignored). Extractors strip trailing slashes. | No effect. |
| URL prefix and base URL | `src/lib/api/api-client.ts` sets `baseURL: getApiBaseUrl()`. Frontend paths do not repeat `/api/v1`. | No double-prefix found. The base value comes from env at build time (unverified for deployment). |
| Path without a leading slash | `GET feedback` (U38). I ran axios `getUri` from the repo's installed version: base `https://api.x.com/api/v1` + `feedback` → `https://api.x.com/api/v1/feedback`; relative base `/api/v1` gives `/api/v1/feedback`. Backend has `GET /feedback`. | **False positive.** The call is fine at path level. |
| Path built at runtime | `POST /grades/sheets/{}/{}` (repo tool only). `grades-contract.api.ts` builds `/grades/sheets/${id}/${action}` with `action` one of submit, approve, publish, lock; reopen has its own call. The backend has all five routes. | **False positive (the repo's backlog also says so).** Not counted in the 39. |
| Helper-wrapped calls | `paged(url)` helpers in `grades-contract.api.ts` and `platform-billing.api.ts`: 4 call sites. | All 4 match backend routes. Other wrappers not searched. |
| Calls with `apiCall({ method, url })` | Covered by the repo tool, not by my extractor. | They add 57 call sites, and none is among the 39 except the sheets false positive above. |
| Backend routes missed by the extractor | `.route(` chains: none found in `modules`. `router.use(` inside modules: none. Strings `/super-admin` and `/school/settings` do not appear anywhere in `apps/api/src`. `app.use("/api/v1/webhooks", ...)`, a static template-preview path and `/admin/queues` are mounted in `app.ts`; none overlaps a flagged call. Both extractors read only literal-path `router.<method>("...")` calls. | A route registered in some other way would be missed by both tools. Not found, but not excluded. |
| Early middleware that could answer first | `app.ts` runs, in order: request context, CORS, webhooks, the global rate limiter, body parsers, optional authentication, tenant resolution and tenant-ownership validation, and only then the `/api/v1` router and the 404 handler. | Could change the first error a flagged call gets (for example a tenant error before a 404). Unverified; no runtime check. |
| Different tenant/admin hosts | Super-admin pages run on the admin host. | Host handling was not exercised. Unverified. |

**Counts:** repo tool 209 call sites; 40 entries flagged; −1 script false positive (`/grades/sheets/{}/{}`) = 39 (as the backlog says); −1 false positive found here (`GET feedback`) = **38 static mismatches**. 209 − 40 = 169 call sites match by path (section 7 lists 168 distinct file-method-path rows).

---

## 7. Endpoints whose paths match but contracts are unverified

Path match means the method and path exist in the backend route files. **For every row below, the following were not verified:** request body fields and types; query parameters (names, defaults, maximums); response shape and field names; success and error envelopes; pagination (`meta`, page and limit); and whether the frontend's permission check equals the backend's. Treat all rows as "path only".

What exists to check contracts today:
- `apps/api/tests/contracts/parity.test.ts` compares **backend** DTOs to the shared `packages/contracts` for 14 named cases (automation, message templates, school preferences, provisioning, impersonation, eight report-card DTOs). It does not read frontend code.
- `apps/web/tests/contracts/me-permissions.test.ts` (7 tests) covers the `/me` permissions shape.
- Most feature types in `apps/web/src/features/*/types` are hand-written. I did not diff them against the backend DTOs.

The table adds what I could read cheaply from the backend route files: the permission or persona it requires, plan feature gates, and the validation schema attached. "none parsed" means my parser found no `validate(...)` on that route; validation may happen inside the use case, so this is not proof of no validation. "Backend-side DTO parity test: partial" means the route's DTO is in the parity test list above.


#### attendance

| Method | Path | Frontend file | Backend permission / persona / plan feature | Backend validation found (body/query) | Backend-side DTO parity test |
|---|---|---|---|---|---|
| GET | `/attendance` | `attendance.api.ts` | attendance.view | none parsed | no |
| GET | `/attendance/classes/:id/register` | `attendance.api.ts` | attendance.view | none parsed | no |
| GET | `/attendance/classes/:id/summary` | `attendance.api.ts` | attendance.view | none parsed | no |
| GET | `/attendance/summary` | `attendance.api.ts` | attendance.view | none parsed | no |
| POST | `/attendance/classes/:id` | `attendance.api.ts` | attendance.mark | SubmitRegisterDto:body | no |
| PUT | `/attendance/:id` | `attendance.api.ts` | attendance.mark | UpdateAttendanceDto:body | no |

#### auth

| Method | Path | Frontend file | Backend permission / persona / plan feature | Backend validation found (body/query) | Backend-side DTO parity test |
|---|---|---|---|---|---|
| POST | `/auth/exchange-impersonation-token` | `auth.api.ts` | auth only (or not parsed) | ImpersonationExchangeDto:body | no |
| POST | `/auth/forgot-password` | `auth.api.ts` | auth only (or not parsed) | ForgotPasswordDto:body | no |
| POST | `/auth/invite/accept` | `auth.api.ts` | auth only (or not parsed) | AcceptInviteDto:body | no |
| POST | `/auth/login` | `auth.api.ts` | auth only (or not parsed) | LoginDto:body | no |
| POST | `/auth/logout` | `auth.api.ts` | auth only (or not parsed) | none parsed | no |
| POST | `/auth/refresh` | `auth.api.ts` | auth only (or not parsed) | none parsed | no |
| POST | `/auth/register` | `auth.api.ts` | auth only (or not parsed) | RegisterDto:body | no |
| POST | `/auth/resend-otp` | `auth.api.ts` | auth only (or not parsed) | ResendOtpDto:body | no |
| POST | `/auth/reset-password` | `auth.api.ts` | auth only (or not parsed) | ResetPasswordDto:body | no |
| POST | `/auth/switch-persona` | `auth.api.ts` | auth only (or not parsed) | SwitchPersonaDto:body | no |
| POST | `/auth/verify-email` | `auth.api.ts` | auth only (or not parsed) | VerifyEmailDto:body | no |

#### classes

| Method | Path | Frontend file | Backend permission / persona / plan feature | Backend validation found (body/query) | Backend-side DTO parity test |
|---|---|---|---|---|---|
| DELETE | `/classes/:id` | `class.api.ts` | classes.manage | none parsed | no |
| DELETE | `/classes/:id/subjects/:id` | `class.api.ts` | classes.manage | none parsed | no |
| GET | `/classes` | `class.api.ts` | classes.view | none parsed | no |
| GET | `/classes/:id` | `class.api.ts` | classes.view | none parsed | no |
| GET | `/classes/:id/subjects` | `class.api.ts` | classes.view | none parsed | no |
| GET | `/classes/subjects/all` | `class.api.ts` | classes.view | none parsed | no |
| PATCH | `/classes/:id/subjects/:id/clear-override` | `class.api.ts` | classes.manage | none parsed | no |
| POST | `/classes` | `class.api.ts` | classes.manage | CreateClassDto:body | no |
| POST | `/classes/:id/subjects` | `class.api.ts` | classes.manage | AssignSubjectDto:body | no |
| POST | `/classes/:id/subjects/bulk-assign` | `class.api.ts` | classes.manage | BulkAssignSubjectsDto:body | no |
| POST | `/classes/apply-teaching-defaults` | `class.api.ts` | classes.manage | none parsed | no |
| POST | `/classes/subjects` | `class.api.ts` | classes.manage | CreateSubjectDto:body | no |
| PUT | `/classes/:id` | `class.api.ts` | classes.manage | UpdateClassDto:body | no |
| PUT | `/classes/:id/class-teacher` | `class.api.ts` | classes.manage | SetClassTeacherDto:body | no |
| PUT | `/classes/:id/progression` | `class.api.ts` | classes.manage | SetClassProgressionDto:body | no |
| PUT | `/classes/subjects/:id/default-teacher` | `class.api.ts` | classes.manage | SetSubjectDefaultTeacherDto:body | no |

#### enrolment

| Method | Path | Frontend file | Backend permission / persona / plan feature | Backend validation found (body/query) | Backend-side DTO parity test |
|---|---|---|---|---|---|
| GET | `/enrolments` | `enrolment.api.ts` | enrolment.view | none parsed | no |
| GET | `/enrolments/promotion-preview` | `promotion.api.ts` | enrolment.promote | none parsed | no |
| POST | `/enrolments` | `enrolment.api.ts` | enrolment.manage | EnrolStudentDto:body | no |
| POST | `/enrolments/bulk` | `enrolment.api.ts` | enrolment.manage | BulkEnrolDto:body | no |
| POST | `/enrolments/promote` | `promotion.api.ts` | enrolment.promote | PromoteStudentsDto:body | no |
| PUT | `/enrolments/:id` | `enrolment.api.ts` | enrolment.manage | UpdateEnrolmentDto:body | no |

#### feedback

| Method | Path | Frontend file | Backend permission / persona / plan feature | Backend validation found (body/query) | Backend-side DTO parity test |
|---|---|---|---|---|---|
| POST | `/feedback` | `feedback.api.ts` | auth only (or not parsed) | SubmitFeedbackDto:body | no |

#### fees

| Method | Path | Frontend file | Backend permission / persona / plan feature | Backend validation found (body/query) | Backend-side DTO parity test |
|---|---|---|---|---|---|
| GET | `/fees/invoices` | `fee.api.ts` | fees.invoices.view | none parsed | no |
| GET | `/fees/invoices/:id` | `fee.api.ts` | fees.invoices.view | none parsed | no |
| GET | `/fees/invoices/:id/payments` | `fee.api.ts` | fees.invoices.view, payments.view | none parsed | no |
| GET | `/fees/my/children` | `family-fees.api.ts` | fees.view | none parsed | no |
| GET | `/fees/my/invoices` | `family-fees.api.ts` | fees.view | none parsed | no |
| GET | `/fees/my/invoices/:id/payments` | `family-fees.api.ts` | fees.view | none parsed | no |
| GET | `/fees/my/statement/:id` | `family-fees.api.ts` | fees.view | none parsed | no |
| GET | `/fees/types` | `fee.api.ts` | fees.setup.view | none parsed | no |
| POST | `/fees/invoices` | `fee.api.ts` | fees.invoices.create | CreateInvoiceDto:body | no |
| POST | `/fees/types` | `fee.api.ts` | fees.types.manage | CreateFeeTypeDto:body | no |
| PUT | `/fees/invoices/:id` | `fee.api.ts` | fees.invoices.create | UpdateDraftInvoiceDto:body | no |

#### grades

| Method | Path | Frontend file | Backend permission / persona / plan feature | Backend validation found (body/query) | Backend-side DTO parity test |
|---|---|---|---|---|---|
| GET | `/grades` | `grade.api.ts` | grades.view | none parsed | no |
| GET | `/grades/sheets/:id` | `grades-contract.api.ts` | grades.view | none parsed | no |
| POST | `/grades/sheets/:id/reopen` | `grades-contract.api.ts` | grades.approve, grades.reopen | ReopenDto:body | no |
| PUT | `/grades/sheets/:id/scores` | `grades-contract.api.ts` | grades.enter | SaveScoresDto:body | no |

#### guardians

| Method | Path | Frontend file | Backend permission / persona / plan feature | Backend validation found (body/query) | Backend-side DTO parity test |
|---|---|---|---|---|---|
| GET | `/guardians` | `guardian.api.ts` | guardians.view | none parsed | no |
| GET | `/guardians/:id` | `guardian.api.ts` | guardians.view | none parsed | no |
| GET | `/guardians/me/children` | `guardian-portal.api.ts` | auth only (or not parsed) | none parsed | no |
| POST | `/guardians` | `guardian.api.ts` | guardians.manage | CreateGuardianDto:body | no |
| POST | `/guardians/:id/invite` | `guardian.api.ts` | guardians.manage | none parsed | no |
| POST | `/guardians/:id/link` | `guardian.api.ts` | guardians.manage | LinkGuardianDto:body | no |
| POST | `/guardians/invite/bulk` | `guardian.api.ts` | guardians.manage | BulkInviteGuardiansDto:body | no |
| PUT | `/guardians/:id` | `guardian.api.ts` | guardians.manage | UpdateGuardianDto:body | no |

#### notifications

| Method | Path | Frontend file | Backend permission / persona / plan feature | Backend validation found (body/query) | Backend-side DTO parity test |
|---|---|---|---|---|---|
| GET | `/notifications/me` | `notification.api.ts` | auth only (or not parsed) | ListNotificationsDto:query | no |
| GET | `/notifications/school` | `notification.api.ts` | notifications.view | ListNotificationsDto:query | no |
| PATCH | `/notifications/me/read-all` | `notification.api.ts` | auth only (or not parsed) | none parsed | no |
| POST | `/notifications/school` | `notification.api.ts` | notifications.send | SendSchoolNotificationDto:body | no |

#### payments

| Method | Path | Frontend file | Backend permission / persona / plan feature | Backend validation found (body/query) | Backend-side DTO parity test |
|---|---|---|---|---|---|
| GET | `/payments` | `payment.api.ts` | payments.view | none parsed | no |
| GET | `/payments/my` | `family-payments.api.ts` | payments.pay | none parsed | no |
| GET | `/payments/my/:id/receipt` | `family-payments.api.ts` | payments.pay | InitializeOnlinePaymentDto:body | no |
| GET | `/payments/online/verify/:id` | `online-payment.api.ts` | payments.pay | none parsed | no |
| GET | `/schools/banks` | `payment.api.ts` | school.payments.manage | none parsed | no |
| POST | `/payments/online/initialize` | `online-payment.api.ts` | payments.pay | InitializeOnlinePaymentDto:body | no |
| POST | `/schools/payment-setup/verify` | `payment.api.ts` | school.payments.manage | VerifyBankAccountDto:body | no |

#### plans

| Method | Path | Frontend file | Backend permission / persona / plan feature | Backend validation found (body/query) | Backend-side DTO parity test |
|---|---|---|---|---|---|
| GET | `/plans` | `plans.api.ts` | auth only (or not parsed) | none parsed | no |
| GET | `/platform/plans` | `plan-admin.api.ts` | platform.plans.view | none parsed | no |
| GET | `/platform/plans/:id` | `plan-admin.api.ts` | platform.plans.view | none parsed | no |
| POST | `/platform/plans` | `plan-admin.api.ts` | platform.plans.manage | CreatePlanDto:body | no |
| POST | `/platform/plans/:id/clone` | `plan-admin.api.ts` | platform.plans.manage | ClonePlanDto:body | no |
| PUT | `/platform/plans/:id` | `plan-admin.api.ts` | platform.plans.manage | UpdatePlanDto:body | no |
| PUT | `/platform/plans/:id/deactivate` | `plan-admin.api.ts` | platform.plans.manage | none parsed | no |
| PUT | `/platform/plans/:id/entitlements` | `plan-admin.api.ts` | platform.plans.manage | SetEntitlementsDto:body | no |
| PUT | `/platform/plans/:id/reactivate` | `plan-admin.api.ts` | platform.plans.manage | none parsed | no |

#### report-cards

| Method | Path | Frontend file | Backend permission / persona / plan feature | Backend validation found (body/query) | Backend-side DTO parity test |
|---|---|---|---|---|---|
| GET | `/report-cards` | `report-card.api.ts` | report_cards.view | none parsed | partial |
| GET | `/report-cards/:id` | `report-card.api.ts` | report_cards.view | none parsed | no |
| POST | `/report-cards/publish` | `report-card.api.ts` | report_cards.publish | none parsed | partial |

#### school

| Method | Path | Frontend file | Backend permission / persona / plan feature | Backend validation found (body/query) | Backend-side DTO parity test |
|---|---|---|---|---|---|
| GET | `/permissions` | `role.api.ts` | roles.view | none parsed | no |
| GET | `/roles` | `role.api.ts` | roles.view | none parsed | no |
| GET | `/school-settings` | `school-settings.api.ts` | school_settings.view | none parsed | no |
| GET | `/schools` | `school.api.ts` | school.view | none parsed | no |
| GET | `/schools/dashboard` | `school.api.ts` | school.dashboard.view | none parsed | no |
| GET | `/schools/documents` | `school.api.ts` | school.documents.manage | none parsed | no |
| GET | `/schools/public/:id` | `school.api.ts` | auth only (or not parsed) | none parsed | no |
| GET | `/schools/setup-checklist` | `school.api.ts` | school.update | none parsed | no |
| GET | `/sessions` | `session.api.ts` | sessions.view | none parsed | no |
| GET | `/sessions/current` | `session.api.ts` | sessions.view | none parsed | no |
| POST | `/school-settings/signature` | `school-settings.api.ts` | school_settings.manage | none parsed | no |
| POST | `/school-settings/stamp` | `school-settings.api.ts` | school_settings.manage | none parsed | no |
| POST | `/schools/documents` | `school.api.ts` | school.documents.manage | UploadDocumentDto:body | no |
| POST | `/schools/logo` | `school.api.ts` | school.update | none parsed | no |
| POST | `/schools/payment-setup` | `school.api.ts` | school.payments.manage | SetupPaymentDto:body | no |
| POST | `/sessions` | `session.api.ts` | sessions.manage | CreateSessionDto:body | no |
| POST | `/sessions/terms` | `session.api.ts` | sessions.manage | CreateTermDto:body | no |
| PUT | `/school-settings` | `school-settings.api.ts` | school_settings.manage | UpdateSchoolSettingsDto:body | no |
| PUT | `/schools` | `school.api.ts` | school.update | UpdateSchoolDto:body | no |
| PUT | `/sessions/:id/set-current` | `session.api.ts` | sessions.manage | none parsed | no |
| PUT | `/sessions/terms/:id` | `session.api.ts` | sessions.manage | UpdateTermDto:body | no |
| PUT | `/sessions/terms/:id/set-current` | `session.api.ts` | sessions.manage | SetCurrentTermDto:body | no |

#### staff

| Method | Path | Frontend file | Backend permission / persona / plan feature | Backend validation found (body/query) | Backend-side DTO parity test |
|---|---|---|---|---|---|
| GET | `/staff` | `staff.api.ts` | staff.view | none parsed | no |
| GET | `/staff/:id` | `staff.api.ts` | staff.view | none parsed | no |
| GET | `/staff/:id/assignments` | `staff.api.ts` | staff.view | none parsed | no |
| GET | `/staff/assignable-branches` | `staff.api.ts` | staff.manage | none parsed | no |
| GET | `/staff/assignable-roles` | `staff.api.ts` | staff.manage | none parsed | no |
| GET | `/staff/me/classes` | `staff.api.ts` | auth only (or not parsed) | none parsed | no |
| POST | `/staff` | `staff.api.ts` | staff.manage | CreateStaffDto:body | no |
| POST | `/staff/:id/deactivate` | `staff.api.ts` | staff.manage | DeactivateStaffDto:body | no |
| POST | `/staff/:id/reactivate` | `staff.api.ts` | staff.manage | none parsed | no |
| PUT | `/staff/:id` | `staff.api.ts` | staff.manage | UpdateStaffDto:body | no |
| PUT | `/staff/:id/branches` | `staff.api.ts` | staff.manage | SetStaffBranchesDto:body | no |
| PUT | `/staff/:id/roles` | `staff.api.ts` | staff.manage | ChangeStaffRolesDto:body | no |

#### students

| Method | Path | Frontend file | Backend permission / persona / plan feature | Backend validation found (body/query) | Backend-side DTO parity test |
|---|---|---|---|---|---|
| GET | `/students` | `student.api.ts` | students.view | none parsed | no |
| GET | `/students/:id` | `student.api.ts` | students.view | none parsed | no |
| GET | `/students/me` | `student.api.ts` | auth only (or not parsed) | none parsed | no |
| POST | `/students` | `student.api.ts` | students.manage | CreateStudentDto:body | no |
| POST | `/students/:id/photo` | `student.api.ts` | students.manage | none parsed | no |
| POST | `/students/import` | `student.api.ts` | students.import | none parsed | no |
| PUT | `/students/:id` | `student.api.ts` | students.manage | UpdateStudentDto:body | no |

#### subscriptions

| Method | Path | Frontend file | Backend permission / persona / plan feature | Backend validation found (body/query) | Backend-side DTO parity test |
|---|---|---|---|---|---|
| DELETE | `/subscriptions/downgrade` | `billing.api.ts` | billing.manage | none parsed | no |
| DELETE | `/subscriptions/payment-methods/:id` | `billing.api.ts` | billing.manage | none parsed | no |
| GET | `/platform/subscriptions/:id` | `platform-billing.api.ts` | platform.subscriptions.view | none parsed | no |
| GET | `/platform/subscriptions/stats` | `platform-billing.api.ts` | platform.subscriptions.view | none parsed | no |
| GET | `/subscriptions` | `billing.api.ts` | billing.view | none parsed | no |
| GET | `/subscriptions/invoices` | `billing.api.ts` | billing.view | none parsed | no |
| GET | `/subscriptions/invoices/:id` | `billing.api.ts` | billing.view | none parsed | no |
| GET | `/subscriptions/payment-methods` | `billing.api.ts` | billing.view | none parsed | no |
| GET | `/subscriptions/verify` | `billing.api.ts` | billing.manage | none parsed | no |
| POST | `/subscriptions/cancel` | `billing.api.ts` | billing.manage | CancelSubscriptionDto:body | no |
| POST | `/subscriptions/change-plan` | `billing.api.ts` | billing.manage | ChangePlanDto:body | no |
| POST | `/subscriptions/downgrade` | `billing.api.ts` | billing.manage | RequestDowngradeDto:body | no |
| POST | `/subscriptions/invoices/:id/pay` | `billing.api.ts` | billing.manage | none parsed | no |
| POST | `/subscriptions/preview` | `billing.api.ts` | billing.view | PreviewChangeDto:body | no |
| POST | `/subscriptions/resume` | `billing.api.ts` | billing.manage | none parsed | no |
| PUT | `/platform/subscriptions/:id/extend` | `platform-billing.api.ts` | platform.subscriptions.manage | ExtendPeriodDto:body | no |
| PUT | `/platform/subscriptions/:id/plan` | `platform-billing.api.ts` | platform.subscriptions.manage | PlatformChangePlanDto:body | no |
| PUT | `/platform/subscriptions/invoices/:id/mark-paid` | `platform-billing.api.ts` | platform.subscriptions.manage | MarkInvoicePaidDto:body | no |
| PUT | `/platform/subscriptions/invoices/:id/void` | `platform-billing.api.ts` | platform.subscriptions.manage | VoidInvoiceDto:body | no |
| PUT | `/subscriptions/auto-renew` | `billing.api.ts` | billing.manage | ToggleAutoRenewDto:body | no |

#### super-admin

| Method | Path | Frontend file | Backend permission / persona / plan feature | Backend validation found (body/query) | Backend-side DTO parity test |
|---|---|---|---|---|---|
| DELETE | `/platform/settings/logo` | `platform-settings.api.ts` | platform.settings.manage | none parsed | no |
| GET | `/notifications/platform` | `platform-notification.api.ts` | platform.notifications.view | ListNotificationsDto:query | no |
| GET | `/platform/schools` | `school-management.api.ts` | platform.schools.view | none parsed | no |
| GET | `/platform/schools/:id` | `school-management.api.ts` | platform.schools.view | none parsed | no |
| GET | `/platform/schools/:id/documents` | `school-management.api.ts` | platform.schools.documents | none parsed | no |
| GET | `/platform/settings` | `platform-settings.api.ts` | auth only (or not parsed) | none parsed | no |
| POST | `/notifications/platform` | `platform-notification.api.ts` | platform.notifications.send | SendPlatformNotificationDto:body | no |
| POST | `/platform/schools` | `school-management.api.ts` | platform.schools.create | CreateSchoolDto:body | no |
| POST | `/platform/settings/logo` | `platform-settings.api.ts` | platform.settings.manage | none parsed | no |
| PUT | `/platform/schools/:id/reactivate` | `school-management.api.ts` | platform.schools.suspend | none parsed | no |
| PUT | `/platform/schools/:id/reject` | `school-management.api.ts` | platform.schools.verify | RejectSchoolDto:body | no |
| PUT | `/platform/schools/:id/suspend` | `school-management.api.ts` | platform.schools.suspend | SuspendSchoolDto:body | no |
| PUT | `/platform/schools/:id/verify` | `school-management.api.ts` | platform.schools.verify | VerifySchoolDto:body | no |
| PUT | `/platform/schools/documents/:id/approve` | `school-management.api.ts` | platform.schools.verify | none parsed | no |
| PUT | `/platform/schools/documents/:id/reject` | `school-management.api.ts` | platform.schools.verify | RejectDocumentDto:body | no |
| PUT | `/platform/settings` | `platform-settings.api.ts` | platform.settings.manage | UpdatePlatformSettingsDto:body | no |

#### user

| Method | Path | Frontend file | Backend permission / persona / plan feature | Backend validation found (body/query) | Backend-side DTO parity test |
|---|---|---|---|---|---|
| GET | `/users/me` | `user.api.ts` | auth only (or not parsed) | none parsed | no |
| GET | `/users/me/permissions` | `user.api.ts` | auth only (or not parsed) | none parsed | no |
| POST | `/users/me/avatar` | `user.api.ts` | auth only (or not parsed) | none parsed | no |
| PUT | `/users/me` | `user.api.ts` | auth only (or not parsed) | UpdateProfileDto:body | no |
| PUT | `/users/me/password` | `user.api.ts` | auth only (or not parsed) | ChangePasswordDto:body | no |

---

## 8. Affected workflows

"Today" describes the code as read; no screen was opened in a browser. IDs refer to section 5.

| ID | Workflow | Who | What the user is meant to do | Unmatched calls | Page(s) | What is available today |
|---|---|---|---|---|---|---|
| W01 | Enter and publish grades | Teacher (own subjects), school admin | Pick a class and subject, enter CA and exam scores, save them, then publish so students and guardians can see them. | U02, U04, U01, U03 | `/school/grades`, `/teaching/grades` | The page loads classes, subjects, enrolments and existing grades (`GET /grades` matches by path; contents unverified). The save and publish actions call removed routes. The backend sheet workflow (list sheets, save scores, submit, approve, publish, lock, reopen) exists and the frontend has hooks for it (`use-grade-sheets.ts`) but **no page imports them** (grep over `src`: no importer), so there is no screen for the working flow. |
| W02 | Set up grading scales | School admin | View and change the grading scale (A1–F9 or custom) used for results. | U05, U06 | `/school/settings` (Grading tab) | The tab is shown and calls the old config routes. Backend `/grades/scales` and `/grades/schemes` (get, set per level, delete) have no frontend caller. No working screen for scales. |
| W03 | Student views own grades | Student | See own published grades for a term. | U07 | `/learning/grades`, `/learning/dashboard` | The dashboard also shows attendance through other calls that match by path. The grades panel depends on the removed route. `/learning/report-cards` is a "Coming soon" placeholder (confirmed in source). |
| W04 | Guardian views a child's grades | Guardian | Open a child and see their grades and attendance. | U08 | `/family/children/:id` | The child page loads the child list and attendance through other calls (path-matched, unverified). The grades table depends on the removed route. |
| W05 | Record a manual (bank/cash) fee payment | Bursar, school admin | On an invoice, record a payment received outside the online gateway. | U14 | `/school/fees`, `/school/fees/:id`, `/finance/fees` (re-exports `/school/fees`) | Invoice lists and detail load (path-matched). Guardians can pay online (`/payments/online/initialize|verify`, path-matched). `/school/payments` lists payments (`GET /payments`). Backend `POST /payments` (needs `payments.record`) has no frontend caller, so there is no working way to record a manual payment from the UI. |
| W06 | Waive or discount an invoice | School admin | Remove or reduce what a student owes. | U15 | `/school/fees`, `/school/fees/:id` | A separate discount dialog uses `PUT /fees/invoices/:id` (path-matched). The waive dialog calls the removed route. Backend adjustments (`/fees/adjustments`, with approve/reject) have no frontend caller. |
| W07 | Invoice a class; copy class fees to a student | School admin, bursar | Generate invoices for every student in a class; or apply a class fee set to one student. | U10, U11, U09 | `/school/fees`; `/school/students/:id` | Both screens exist and call removed routes. Backend `POST /fees/invoices/generate` and `/issue` have no frontend caller. The single-invoice create hook (`useCreateInvoice`) has no importer, so I found no other UI path to create invoices. |
| W08 | See defaulters and send reminders | Bursar, school admin | List students who owe, then notify them. | U16, U17 | `/school/fees`, `/finance/fees`, `/finance/dashboard` | The invoice list is available. The defaulters list uses a removed path (a similar route exists at `/fees/reports/defaulters`). No reminder route exists in the backend route list. |
| W09 | Edit or remove a line item on an invoice | School admin | Change one fee line on an existing invoice. | U12, U13 | none (hooks have no importer) | No screen is affected. No backend route for invoice items exists. |
| W10 | Generate report cards for a class | School admin | Produce report cards for a class and track the job. | U19, U20, U18 | `/school/report-cards` | The list loads (`GET /report-cards` matches). The bulk dialog and status poll call removed routes. Backend `POST /report-cards/generate` and `GET /report-cards/class-pdf/status/:jobId` have no frontend caller. Single-card generate hook has no importer. |
| W11 | Teacher adds remarks | Teacher, principal | Write a remark on a report card. | U21 | `/teaching/report-cards` | The list is shown. Saving remarks calls a removed route. Backend `PUT /report-cards/:id/remarks` has no frontend caller. |
| W12 | Send / deliver report cards | School admin | Make report cards available or send them to parents. | U22 | `/school/report-cards` | "Publish" (`POST /report-cards/publish`) matches by path. "Send" calls a removed route. Whether publish also delivers is unverified. |
| W13 | Show student names on report-card pages | Teacher, school admin | See which student each card belongs to. | U25 | `/school/report-cards`, `/teaching/report-cards` | The hook throws on a failed response, so the query goes into an error state. What the page then shows (ids, blank, or an error) was not checked. Backend `GET /students/lookup` exists, with no frontend caller. |
| W14 | Guardian / student views report cards | Guardian, student | Open a child's or own report card. | U23, U24 | `/family/report-cards`, `/family/children/:id` | Student page `/learning/report-cards` is a placeholder. Both guardian calls would be read by the backend as `GET /report-cards/:id`.  |
| W15 | Deactivate a student | School admin | Mark a student inactive. | U26 | `/school/students/:id` | The button exists and sends `DELETE /students/:id`. Backend has `POST /students/:id/deactivate`, `/reactivate`, `/undo-graduation`, `/transfer`, none with a frontend caller. |
| W16 | Add many students with the quick-entry grid | School admin | Type several students into a grid and save. | U27 | `/school/students`, `/onboarding/setup` | CSV import works through a different path: `ImportStudentDialog` posts to `/students/import`, which matches. The grid, including its use during onboarding setup, calls the removed route. |
| W17 | Mark one notification as read | Any inbox user | Open a notification and mark it read. | U28 | `/school/notifications`, `/teaching/notifications`, `/family/notifications` | "Mark all as read" uses `PATCH /notifications/me/read-all`, which matches. |
| W18 | Upload letterhead for report cards | School admin | Add a school letterhead image. | U29 | `/school/settings` (Report card tab) | Stamp and signature uploads (profile tab) call `/school-settings/stamp|signature`, which match by path. Letterhead calls a wrong prefix. Field name `letterhead` equals the backend contract. |
| W19 | Platform dashboard numbers | Platform owner | See school counts, revenue and MRR trend. | U30, U31 | `/dashboard` (admin host) | Schools list on the same page uses `/platform/schools` (matches). Stats and MRR calls fail. No MRR route exists in the backend. |
| W20 | Platform user list and deactivate | Platform owner | Find platform users and deactivate one. | U32, U33 | `/users` (admin host) | Backend `GET /users` and `POST /users/:id/deactivate` exist with no frontend caller. |
| W21 | Impersonate a school admin | Platform owner | Open a school as its admin for support. | U34, U35 | `/dashboard`, `/schools/:id` (button) | Backend `POST /platform/schools/:id/impersonate` exists. There are two frontend copies of the call. The used one (`super-admin.api.ts`) expects `{ redirectUrl }`; the unused one (`school-management.api.ts`) expects `{ accessToken, school, admin }`. Which shape the backend returns is unverified. |
| W22 | School activity feed | Platform owner | See recent actions in a school. | U36 | `/schools/:id` | Rest of the school page (details, documents, suspend, reactivate) uses `/platform/schools/...` and matches by path. |
| W23 | Reset a school admin's password | Platform owner | Send a reset for the school admin. | U37 | `/schools/:id` | Backend `POST /users/schools/:id/admin/reset-password` exists with no frontend caller. |
| W24 | Reply to or close feedback | Platform owner | Answer user feedback and set its status. | U39, U38 | `/feedback` (admin host) | The list call is a false positive and should load. The update call uses a removed method and path; the backend has separate status and respond routes. |

---

## 9. Other findings (not endpoint mismatches)

### 9.1 Authentication and session (CONFIRMED by reading; unexercised)
- One axios client with cookies (`withCredentials: true`), refresh on 401 through a shared coordinator with one retry, session-ended and must-change-password events, maintenance redirect. `proxy.ts` redirects to login when the access and refresh cookies are both absent, and rewrites `/login` by host. No tokens in browser storage (`localStorage` is used only in `last-portal-storage.ts` and `onboarding-storage.ts`).
- Login, refresh, logout and impersonation were **not run** against a backend.

### 9.2 Permission guards and navigation
- `src/lib/route-access.ts` is a single rule table (persona, permission keys, scope) used by the route guard and the menu. Its header says it is UX only and that "the API still enforces every request" and that a path with no rule is allowed. That is safe only if the API enforces everything; **the list of paths without a rule was not reviewed** (unverified).
- Pages for the workflows in section 8 are reachable by role rules; I did not check which menu entry shows each one.
- **Observation, unverified impact:** the platform Users menu entry requires `platform.users.manage` in `route-access.ts`, while backend `GET /users` requires `platform.users.view`. A role holding one but not the other would see a mismatch. I did not check which roles hold which keys.
- `src/lib/auth/destination.ts:15` has an unused `_permissions` argument (lint warning).

### 9.3 Loading, empty, success and error states
- `API.get/post/...` **never throws**: on failure it returns `{ success: false, message, code }` (`api-client.ts`, `request()`). Each hook must check `success`. The hooks I read for section 8 do (for example `useStudentsBatch` throws on `!res.success`). I did **not** review every hook. A hook that forgets would show a failed call as empty data. **UNVERIFIED across the codebase.**
- 57 of 73 `page.tsx` files mention loading, error or empty handling by text search. This does not show those states are right.
- There is no `error.tsx`, `loading.tsx` or `global-error.tsx` under `src/app`; only `not-found.tsx`.
- Placeholder: `/learning/report-cards` renders a "Coming soon" component.

### 9.4 Tests (see also section 4)
No component, page or end-to-end tests. `msw` unused. No frontend-to-route comparison in CI. The `web` CI job cannot fail a merge.

### 9.5 Documentation
- `apps/web/README.md` is one line (CONFIRMED).
- Good material exists in `docs/frontend/` (contract audit, grades and fees review, deployment, roadmap) and `docs/POST_STABILIZATION_BACKLOG.md` §7.1, which lists the same 39 calls. `docs/frontend/CONTRACT_AUDIT.md` says its per-feature counts were not re-run after the last rebase, so they are dated.
- The backlog statement that nothing "was found to stop the integrated branches working together" is about the branches integrating. It is consistent with this report only if "working together" means "builds and passes tests". Section 8 shows screens whose calls have no route.
- `docs/PROJECT_BRIEF.md` exists in the repo. I did not compare it with the code. The older brief I was given earlier in this project describes roles as a simple matrix, while the code uses persona, permission keys and scopes.

### 9.6 Dead code (CONFIRMED by name search)
Service functions or hooks with no caller that touch flagged routes: `gradeApi.enter`, `schoolManagementApi.impersonateSchool`, and hooks `useCreateInvoice`, `useBulkCreateInvoices`, `useInvoiceClass`, `useUpdateInvoiceItem`, `useRemoveInvoiceItem`, `useWaiveInvoice`, `useUpdateGrade`, `useReportCard`, `useGenerateReportCard`, `useVerifySchool`, `useRejectSchool`, `useUploadStudentPhoto`. The grade-sheet hooks in `use-grade-sheets.ts` also have no importer.

### 9.7 Lint
62 warnings, 0 errors (section 4). Examples read from the lint output: unused variables or imports in `(auth)/verify-email/page.tsx` (`useAuthStore`), `school/grades/page.tsx` (`allSubjects`), `school/payments/page.tsx` (`Search`, `Input`), `school/students/[id]/page.tsx` (four icons and `ComingSoon`); "Compilation Skipped: Use of incompatible library" in `school/guardians/new`, `school/guardians/[id]`, `school/staff/new` and `school/students/new` pages.

---

## 10. Findings register and proposed priorities

Priority uses the definitions in section 2. **Release impact** is separate and is the product owner's call.

| ID | Finding | Evidence | Status | Proposed priority | Release impact (for decision) | Depends on |
|---|---|---|---|---|---|---|
| F01 | Grade entry, publish, scale setup and student/guardian grade views call removed routes; the working sheet workflow has hooks but no screen | U01–U08; no importer of `use-grade-sheets` | Static CONFIRMED; runtime UNVERIFIED | P2 | High: the grades workflow is unavailable from the UI (W01–W04) | Sheet workflow screens; decision whether `GET /grades` serves student/guardian scopes |
| F02 | Manual payment, waive, class invoicing, copy fees, defaulters and reminders call removed routes | U09–U17 | Static CONFIRMED; runtime UNVERIFIED | P2 | High for bursar workflows (W05–W09) | Backend decision for "reminders" and "invoice items" (no route exists) |
| F03 | Report-card calls use removed routes (endpoint level only; product review is separate, section 11) | U18–U25 | Static CONFIRMED; runtime UNVERIFIED | P2 | High (W10–W14) | Section 11 review |
| F04 | Platform owner dashboard stats, MRR, users, impersonation, activity feed, admin password reset and feedback update call removed routes | U30–U37, U39 | Static CONFIRMED; runtime UNVERIFIED | P2 | Medium: platform operations only; school list and review calls match (W19–W24) | MRR has no backend route |
| F05 | Student deactivate, quick-entry grid, student lookup, mark-one-read and letterhead upload use wrong method or prefix | U25–U29 | Static CONFIRMED; runtime UNVERIFIED | P2 | Medium; CSV import and mark-all-read are alternatives (W13, W15–W18) | — |
| F06 | Web CI job is non-blocking (`continue-on-error: true`, `ci.yml:39`) | Read | CONFIRMED | P2 (missing safeguard) | Process risk | — |
| F07 | No frontend-to-route comparison in CI, no component or end-to-end tests, `msw` unused | Sections 4, 9.4 | CONFIRMED | P2 (missing tests with plausible impact: F01–F05 passed all checks) | Process risk | F06 |
| F08 | Whether every hook checks `success` from the non-throwing `API.*` wrapper | Section 9.3 | UNVERIFIED | Not assigned until hooks are reviewed | Unknown | — |
| F09 | Hand-written feature types not tied to `packages/contracts`; contracts compared for ~14 backend cases only | Section 7 | CONFIRMED pattern; drift not measured | P3 | — | — |
| F10 | Every path-matched endpoint has unverified request/response/pagination/permission contracts | Section 7 | UNVERIFIED | Not assigned; needs a runtime or contract-test pass | Unknown | A running backend |
| F11 | Observation: Users page guard key `platform.users.manage` versus backend `platform.users.view` | `route-access.ts`; `user.routes.ts` | SUSPECTED | P3 | Low | Role-to-key data |
| F12 | No `error.tsx`, `loading.tsx` or `global-error.tsx` | `find` | CONFIRMED | P3 | Low | — |
| F13 | Dead service functions and hooks | Section 9.6 | CONFIRMED | P3 | None | — |
| F14 | `apps/web/README.md` is one line | Read | CONFIRMED | P3 | None | — |
| F15 | 62 lint warnings | Section 4 | CONFIRMED | P3 | None | — |
| F16 | Backend routes with no frontend caller (301 of 469 by my matching) | Section 12 | CONFIRMED as "no static caller found"; some may be intentionally unbuilt | Informational | Product scope | — |

**P0: none identified. P1: none identified.** This is limited to what static reading can show: no cross-tenant, privilege, data-integrity or outage defect was found in the frontend, and no authorization or runtime testing was done.

**Escalation note.** If the product owner treats F01 or F02 as launch blockers, they can be raised to P1 after the runtime check in "Next steps" confirms the failures. The definitions in section 2 do not make that automatic.

---

## 11. Report Cards review boundary

A deeper Report Cards product-gap review will be done separately. This document therefore:
- includes Report Cards only as endpoint rows (U18–U24), workflows W10–W14, and finding F03;
- makes **no comparison against any Report Cards product proposal** and no statement about which features report cards should have;
- no longer contains the first version's remarks about missing report-card screens, which had no source evidence.

For that review, these existing materials are relevant but were **not reviewed** here: `docs/REPORT_CARDS_NOTES.md`, `packages/contracts/src/report-cards.ts`, and the six report-card DTO cases in `apps/api/tests/contracts/parity.test.ts`.

---

## 12. Appendix: backend routes with no static frontend caller

By my matching, **301 of 469** backend routes have no `API.x("literal")`, `apiCall({ url: "literal" })` or `paged("literal")` caller in `apps/web/src`. "No caller found" is not proof of absence: a call built another way would be missed. Some modules are known to have no screen yet (`docs/frontend/CONTRACT_AUDIT.md` lists branches, expenses, payroll, finance and others). Grouped by first path segment.

<details>
<summary>Show the 301 routes</summary>

- **/audit** (1): `GET /audit`
- **/auth** (6): `POST /auth/invite/send`; `POST /auth/invite/validate`; `GET /auth/invites`; `POST /auth/invites/:id/resend`; `POST /auth/invites/:id/revoke`; `POST /auth/logout-all`
- **/automations** (6): `GET /automations`; `GET /automations/:id`; `PATCH /automations/:id`; `POST /automations/:id/dry-run`; `POST /automations/:id/run`; `GET /automations/:id/runs`
- **/branches** (9): `GET /branches`; `POST /branches`; `GET /branches/mine`; `GET /branches/:id`; `PUT /branches/:id`; `DELETE /branches/:id`; `PUT /branches/:id/deactivate`; `GET /branches/:id/members`; `PUT /branches/:id/reactivate`
- **/budgets** (9): `GET /budgets`; `POST /budgets`; `GET /budgets/:id`; `PUT /budgets/:id`; `DELETE /budgets/:id`; `POST /budgets/:id/activate`; `POST /budgets/:id/close`; `PUT /budgets/:id/lines`; `GET /budgets/:id/vs-actual`
- **/classes** (1): `PUT /classes/subjects/:id`
- **/events** (16): `GET /events`; `POST /events`; `GET /events/types`; `POST /events/types`; `PATCH /events/types/:id`; `DELETE /events/types/:id`; `GET /events/:id`; `PATCH /events/:id`; `DELETE /events/:id`; `GET /events/:id/audience`; `POST /events/:id/cancel`; `POST /events/:id/cover`; `DELETE /events/:id/cover`; `POST /events/:id/notify`; `POST /events/:id/publish`; `POST /events/:id/reschedule`
- **/expenses** (14): `GET /expenses`; `POST /expenses`; `GET /expenses/petty-cash`; `GET /expenses/reports/creditors`; `GET /expenses/reports/expenses`; `GET /expenses/:id`; `PUT /expenses/:id`; `DELETE /expenses/:id`; `POST /expenses/:id/approve`; `POST /expenses/:id/payments`; `POST /expenses/:id/payments/:id/reverse`; `POST /expenses/:id/reject`; `POST /expenses/:id/submit`; `POST /expenses/:id/void`
- **/feedback** (6): `GET /feedback`; `GET /feedback/my`; `GET /feedback/:id`; `DELETE /feedback/:id`; `PATCH /feedback/:id/respond`; `PATCH /feedback/:id/status`
- **/fees** (34): `GET /fees/adjustments`; `POST /fees/adjustments`; `GET /fees/adjustments/:id`; `POST /fees/adjustments/:id/approve`; `POST /fees/adjustments/:id/reject`; `GET /fees/discount-rules`; `POST /fees/discount-rules`; `PUT /fees/discount-rules/:id`; `DELETE /fees/discount-rules/:id`; `POST /fees/invoices/generate`; `POST /fees/invoices/issue`; `POST /fees/invoices/late-fees/run`; `POST /fees/invoices/opening-balances`; `DELETE /fees/invoices/:id`; `PUT /fees/invoices/:id/instalments`; `GET /fees/invoices/:id/instalments`; `DELETE /fees/invoices/:id/instalments`; `POST /fees/invoices/:id/issue`; `POST /fees/invoices/:id/void`; `GET /fees/reports/ageing`; `GET /fees/reports/collections`; `GET /fees/reports/defaulters`; `GET /fees/statements/:id`; `GET /fees/structures`; `POST /fees/structures`; `GET /fees/structures/:id`; `PUT /fees/structures/:id`; `DELETE /fees/structures/:id`; `GET /fees/students/:id/discounts`; `POST /fees/students/:id/discounts`; `DELETE /fees/students/:id/discounts/:id`; `GET /fees/types/:id`; `PUT /fees/types/:id`; `DELETE /fees/types/:id`
- **/finance** (48): `GET /finance/accounts`; `POST /finance/accounts`; `GET /finance/accounts/:id`; `PUT /finance/accounts/:id`; `DELETE /finance/accounts/:id`; `POST /finance/accounts/:id/deactivate`; `POST /finance/accounts/:id/reactivate`; `GET /finance/dashboard`; `GET /finance/journals`; `POST /finance/journals`; `GET /finance/journals/:id`; `POST /finance/journals/:id/reverse`; `POST /finance/opening-balances`; `GET /finance/periods`; `POST /finance/periods/:id/close`; `GET /finance/periods/:id/close-checklist`; `POST /finance/periods/:id/reopen`; `GET /finance/reconciliation/accounts`; `POST /finance/reconciliation/auto-match`; `GET /finance/reconciliation/bank-lines`; `POST /finance/reconciliation/bank-lines/:id/entry`; `GET /finance/reconciliation/book-lines`; `POST /finance/reconciliation/book-lines/clear`; `POST /finance/reconciliation/matches`; `DELETE /finance/reconciliation/matches/:id`; `GET /finance/reconciliation/reconciliations`; `POST /finance/reconciliation/reconciliations`; `POST /finance/reconciliation/reconciliations/:id/reopen`; `GET /finance/reconciliation/statements`; `POST /finance/reconciliation/statements`; `DELETE /finance/reconciliation/statements/:id`; `GET /finance/reconciliation/suggestions`; `GET /finance/reconciliation/summary`; `GET /finance/reports`; `GET /finance/reports/account-balances`; `GET /finance/reports/cash-book`; `GET /finance/reports/:id`; `GET /finance/reports/:id/export`; `GET /finance/settings`; `PUT /finance/settings`; `GET /finance/settlements`; `POST /finance/settlements`; `POST /finance/settlements/report`; `POST /finance/settlements/report/preview`; `GET /finance/settlements/unsettled`; `GET /finance/settlements/:id`; `POST /finance/settlements/:id/reverse`; `POST /finance/transfers`
- **/grades** (11): `GET /grades/scales`; `PUT /grades/scales/:id`; `DELETE /grades/scales/:id`; `GET /grades/schemes`; `PUT /grades/schemes/:id`; `DELETE /grades/schemes/:id`; `GET /grades/sheets`; `POST /grades/sheets/:id/approve`; `POST /grades/sheets/:id/lock`; `POST /grades/sheets/:id/publish`; `POST /grades/sheets/:id/submit`
- **/guardians** (2): `PUT /guardians/:id/students/:id`; `DELETE /guardians/:id/students/:id`
- **/message-templates** (5): `GET /message-templates`; `GET /message-templates/:id`; `PUT /message-templates/:id/:id`; `DELETE /message-templates/:id/:id`; `POST /message-templates/:id/:id/preview`
- **/my** (3): `GET /my/payslips`; `GET /my/payslips/:id`; `GET /my/payslips/:id/document`
- **/notifications** (3): `PATCH /notifications/me/:id/read`; `GET /notifications/platform-inbox`; `PATCH /notifications/platform-inbox/:id/read`
- **/payments** (16): `POST /payments`; `POST /payments/allocation-preview`; `POST /payments/credit/apply`; `GET /payments/credit/:id`; `POST /payments/online/settlements`; `GET /payments/refunds`; `POST /payments/refunds`; `GET /payments/refunds/:id`; `POST /payments/refunds/:id/approve`; `POST /payments/refunds/:id/pay`; `POST /payments/refunds/:id/reject`; `GET /payments/:id`; `POST /payments/:id/confirm`; `GET /payments/:id/receipt`; `POST /payments/:id/reject`; `POST /payments/:id/reverse`
- **/payroll** (38): `GET /payroll/components`; `POST /payroll/components`; `GET /payroll/components/:id`; `PUT /payroll/components/:id`; `DELETE /payroll/components/:id`; `POST /payroll/components/:id/deactivate`; `POST /payroll/components/:id/reactivate`; `GET /payroll/loans`; `POST /payroll/loans`; `GET /payroll/loans/:id`; `POST /payroll/loans/:id/cancel`; `GET /payroll/payslips`; `GET /payroll/payslips/:id`; `GET /payroll/payslips/:id/document`; `GET /payroll/profiles`; `POST /payroll/profiles`; `GET /payroll/profiles/:id`; `GET /payroll/remittances`; `POST /payroll/remittances`; `GET /payroll/remittances/due`; `POST /payroll/remittances/:id/reverse`; `GET /payroll/runs`; `POST /payroll/runs`; `GET /payroll/runs/:id`; `POST /payroll/runs/:id/approve`; `POST /payroll/runs/:id/calculate`; `POST /payroll/runs/:id/cancel`; `POST /payroll/runs/:id/pay`; `POST /payroll/runs/:id/reject`; `POST /payroll/runs/:id/reverse`; `POST /payroll/runs/:id/submit`; `GET /payroll/transfers`; `POST /payroll/transfers/reconcile`; `GET /payroll/transfers/runs/:id`; `POST /payroll/transfers/runs/:id/send`; `POST /payroll/transfers/runs/:id/start`; `POST /payroll/transfers/:id/cancel`; `POST /payroll/transfers/:id/retry`
- **/plans** (1): `GET /plans/:id`
- **/platform** (15): `GET /platform/audit`; `GET /platform/schools/overview`; `GET /platform/schools/provisioning`; `PUT /platform/schools/:id`; `POST /platform/schools/:id/impersonate`; `POST /platform/schools/:id/provisioning/retry`; `GET /platform/subscriptions`; `GET /platform/subscriptions/invoices`; `GET /platform/subscriptions/payment-exceptions`; `PUT /platform/subscriptions/payment-exceptions/:id/resolve`; `GET /platform/subscriptions/schools/:id/invoices`; `GET /platform/webhooks`; `GET /platform/webhooks/summary`; `GET /platform/webhooks/:id`; `POST /platform/webhooks/:id/retry`
- **/recurring-expenses** (8): `GET /recurring-expenses`; `POST /recurring-expenses`; `POST /recurring-expenses/run`; `GET /recurring-expenses/:id`; `PUT /recurring-expenses/:id`; `DELETE /recurring-expenses/:id`; `POST /recurring-expenses/:id/pause`; `POST /recurring-expenses/:id/resume`
- **/report-cards** (10): `GET /report-cards/class-pdf`; `GET /report-cards/class-pdf/status/:id`; `POST /report-cards/generate`; `GET /report-cards/overview`; `GET /report-cards/template-preview`; `GET /report-cards/templates`; `POST /report-cards/unpublish`; `GET /report-cards/:id/pdf`; `GET /report-cards/:id/preview`; `PUT /report-cards/:id/remarks`
- **/roles** (5): `POST /roles`; `GET /roles/:id`; `PUT /roles/:id`; `DELETE /roles/:id`; `GET /roles/:id/members`
- **/school-settings** (3): `POST /school-settings/letterhead`; `GET /school-settings/preferences`; `PUT /school-settings/preferences`
- **/sessions** (5): `GET /sessions/calendar/events`; `POST /sessions/calendar/events`; `PUT /sessions/calendar/events/:id`; `DELETE /sessions/calendar/events/:id`; `PUT /sessions/:id`
- **/staff** (3): `GET /staff/export`; `GET /staff/me`; `POST /staff/:id/invite`
- **/students** (7): `POST /students/import/preview`; `GET /students/import/template`; `GET /students/lookup`; `POST /students/:id/deactivate`; `POST /students/:id/reactivate`; `POST /students/:id/transfer`; `POST /students/:id/undo-graduation`
- **/users** (9): `GET /users`; `GET /users/me/access`; `DELETE /users/me/avatar`; `GET /users/me/sessions`; `DELETE /users/me/sessions/:id`; `POST /users/schools/:id/admin/reset-password`; `GET /users/:id`; `POST /users/:id/deactivate`; `POST /users/:id/reactivate`
- **/vendors** (7): `GET /vendors`; `POST /vendors`; `GET /vendors/:id`; `PUT /vendors/:id`; `DELETE /vendors/:id`; `POST /vendors/:id/deactivate`; `POST /vendors/:id/reactivate`

</details>

---

## 13. Reproduction

```
git checkout refactor/modules            # fadad1b
npm ci --ignore-scripts
npm run typecheck:web
npm run test:web
npm run lint:web
python3 tools/audit-web-endpoints.py     # repo tool: 209 web calls, 469 backend routes, 40 entries
```

My own extractors (throwaway scripts, not committed) read `apps/api/src/routes/index.ts` and each router file for routes, and `API.<method>(...)` for frontend calls, then traced consumers by symbol-name search. Not run: `next build`, API tests, anything against a live backend.

## 14. Next steps (suggested; nothing has been started)

1. Run the web app against a local backend and open the 24 workflows in section 8 to turn "expected" into observed results. This decides whether F01 and F02 move to P1.
2. Review the 38 mismatches with the backend owners to settle replacement routes, especially those with no backend route (U12, U13, U17, U31).
3. Run the contract-verification pass for section 7, starting with the ones that carry money or grades.
4. Product-owner decision on CI: make the web job blocking and add the endpoint comparison.
