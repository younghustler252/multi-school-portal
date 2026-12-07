# SchoolOS: Infrastructure and Architecture Audit

| | |
|---|---|
| Date | 2026-12-07 |
| Baseline | `refactor/modules` at `fadad1b917e3c613688171a920102084c329fe27` |
| Compared | Analytics PR #85, head `f6fe16e` |
| Scope | Database, authentication, API contracts, analytics, report cards, engineering infrastructure |
| Nature | Read-only. No application code, schema, migration or existing branch was changed. |

## 1. Summary

The core design is careful in many places: one PostgreSQL schema per school, resumable provisioning, hashed and rotating tokens, and a well guarded report card publish step. Migrations replay cleanly on an empty database and CI is green.

Green CI does not mean the product can ship. Two problems block a launch:

1. **The production API build leaves out the generated Prisma clients**, so the built server would not start (INF-01).
2. **The web app calls 37 API routes that do not exist**, including grade entry, report cards, family views, parts of fees and the platform admin area (API-01).

Next in line: database tests never run in CI, tenant migration failures exit as success, there are no scheduled backups, the global rate limit is likely too low for a school, and published report cards keep no revision history.

**The report card proposal comparison is not done.** The "Academic Reporting & Results Management" proposal was not supplied with the request and is not in the repository (RC-00).

| Severity | Meaning |
|---|---|
| P0 | Blocks launch or deployment, or exposes data now |
| P1 | Fix before the first school goes live |
| P2 | Fix soon |
| P3 | Hygiene |

| Status | Meaning |
|---|---|
| Confirmed | Shown by code, configuration, CI logs or a reproduction here |
| Suspected | The code points to it, but the effect was not reproduced |
| Unverified | Could not be checked |

## 2. Method and limits

**Done**

- Read schemas, migrations, auth, tenancy, report card, grading and infrastructure code at the baseline.
- Read the CI logs for the baseline commit (run `47679363032`): API 1918 tests passed, 0 failed; web 357 tests in 34 files passed; web typecheck and build passed; web lint had 0 errors and 62 warnings.
- Replayed all 26 public and 47 tenant migrations on an empty PostgreSQL 16 database (36 and 86 tables). The development compose file uses PostgreSQL 15.
- Compared the replayed database with the Prisma schemas for tables, columns, enums and declared indexes. No drift found there. Defaults and foreign key actions were not compared.
- Ran `tools/audit-web-endpoints.py` and a scratch TypeScript emit of the API.
- Compared PR #85 using `git merge-tree` and diffs.

**Not done**

- Package installs were not available, so tests, typecheck and lint were not run locally. Results come from CI.
- The API was never started. No HTTP, load or penetration tests were run.
- No production or staging data or configuration was seen.
- Finance, payroll, webhooks and other business modules were not reviewed in depth.
- Git history was not scanned for secrets. A pattern search of the tracked files found none.

## 3. Database

### What works well

- `provision-schema` and `tenant-schema-builder.ts` use an advisory lock, one transaction per migration, and can resume.
- `getTenantClient` validates the schema name, refuses `public`, and sets `search_path`.
- The tenant comes from the host name. `validateTenantOwnership` and RBAC `ensureAccess` check it against the token. Platform sessions cannot act inside a school.
- Invite revoke and resend, billing invoice read and checkout, and payment method removal filter by `schoolId`. This was a spot check, not a review of every query on shared tables.
- Settlement account numbers are encrypted.

### Findings

| ID | Sev | Status | Finding and evidence |
|---|---|---|---|
| DB-01 | P1 | Confirmed | **Tenant migration failures look like success.** `scripts/apply-migration-to-existing-schools.ts` only logs a per-school failure (line 80) and ends with `process.exit(0)` (line 90). It takes no lock, and `getAppliedMigrations` has a bare `catch` (line 17). A deploy can continue with schools on different schemas. |
| DB-02 | P2 | Confirmed | **Term uniqueness was dropped.** `20261027100000_unique_names` creates unique `Term(sessionId, name)`; `20261029223737_updates_in_models` drops it. The schema does not declare it. The database no longer stops two terms with the same name in one session, and no index leads on `Term.sessionId`. Application-level checks may still apply. |
| DB-03 | P2 | Confirmed (exposure) | **Hand-written constraints are invisible to Prisma.** Expression and partial unique indexes (for example `Guardian_email_lower_key`, `FeeInvoice_student_structure_live_key`, `PayrollRun_one_live_per_month`, `PaymentAttempt_one_pending_checkout`) and 55 tenant `CHECK` constraints exist only in SQL. A later generated migration can remove or miss them without a schema diff showing it. DB-02 may be an instance of this. |
| DB-04 | P2 | Suspected | **Connection use grows with active schools.** `prisma.client.ts` holds a public pool (max 20) plus a pool (max 5) per school, never removed from the map. Idle connections close, but about 16 busy schools in one process could reach PostgreSQL's default limit of 100. |
| DB-05 | P3 | Confirmed | **Foreign keys without a leading index:** 3 of 31 public (`Invite.sentById`, `Subscription.couponId`, `SubscriptionInvoice.planId`) and 29 of 137 tenant (for example `ClassSubject.staffId/subjectId/termId`, `Enrolment.classId/termId`, `Grade.classSubjectId/termId`, `StudentGuardian.guardianId`). Query impact was not measured. |
| DB-06 | P3 | Confirmed | **Many `*Id` columns have no foreign key** (35 public, 124 tenant). Many cross schemas by design. Some do not, for example `Invite.schoolId`, `RefreshToken.schoolId`, `Budget.sessionId`, `Expense.branchId/termId`, `Payslip.staffId`, `StaffLoan.staffId`, `Student.graduatedTermId`. Existing orphan rows are unverified. |
| DB-07 | P3 | Confirmed | `scripts/backfill-migration-tracking.ts` uses the cutoff `20260805000000_add_class_teacher`, which does not exist (the real one is `20260825170812`). The builder log still tells the operator to run it. |
| DB-08 | P3 | Confirmed | `School.customDomain` is neither unique nor indexed, and the resolver uses `findFirst`. No application path sets it yet. |
| DB-09 | P3 | Confirmed | Two pairs of tenant migrations share a timestamp (`20261027090000`, `20261031090000`). |

## 4. Authentication

### Architecture

A `User` is global (public schema). School access comes from a membership in that school's schema, with RBAC scopes `ALL`, `BRANCH`, `ASSIGNED` and `OWN`. Access tokens last 15 minutes; refresh tokens are stored as HMAC hashes and rotated.

### What works well

Reuse detection with family revocation (10 second grace), dummy bcrypt comparison and generic errors, atomic OTP attempt limits (5, with a 60 second cooldown), single-use impersonation tickets with a 60 minute cap, no password change or persona switch while impersonating, `httpOnly` host-only `SameSite=Lax` cookies, trust-proxy validation, session list and revoke, role delegation limits, and a per email and IP login limiter (5 per 15 minutes).

### Findings

| ID | Sev | Status | Finding and evidence |
|---|---|---|---|
| AUTH-01 | P1 | Confirmed (config), Suspected (impact) | **Global limit of 100 requests per 15 minutes per IP** (`rate-limit.middleware.ts` line 23, applied in `app.ts` line 54). A school behind one NAT shares it. If `TRUST_PROXY` is unset behind a proxy, all users can share one address. |
| AUTH-02 | P2 | Confirmed | **Account lock reveals a correct password.** `login.usecase.ts` checks `lockedUntil` (line 80) after the password comparison: a wrong password returns `INVALID_CREDENTIALS`, a right one returns `ACCOUNT_LOCKED`. Distributed guessing can continue during a lock. The failure count does not decay until a successful login. |
| AUTH-03 | P2 | Confirmed | **One OTP limiter counter (5 per 15 minutes per IP)** is shared by verify email, resend, forgot password and reset password. A normal recovery can exhaust it, more so on a shared school network. |
| AUTH-04 | P2 | Confirmed | **Guardian and student invites are not bound to the record's email.** `send-invite.usecase.ts` checks the email only for staff records, so `POST /auth/invite/send` can link a guardian or student record to any address. It requires `users.invite`, which no default non-admin role grants. The guardians module's own invite route uses the stored email. |
| AUTH-05 | P2 | Suspected | **Failed invite acceptance can leave partial links.** `linkPersonaEntity` sets `record.userId` before the membership and school link are created. The error path only releases the invite and deletes a new user, which can leave a record that cannot be linked again or an orphan membership. Code path read, not reproduced. |
| AUTH-06 | P2 | Confirmed | **No multi-factor authentication**, including for platform admins who can impersonate. The `security.two_factor` feature is inactive. |
| AUTH-07 | P2 | Confirmed (gap) | **Not ready for Google login.** See below. |
| AUTH-08 | P3 | Confirmed | Access tokens stay valid for up to 15 minutes after logout or password reset. The permission cache is 15 seconds and `invalidate()` only affects one process. |
| AUTH-09 | P3 | Confirmed | `deleteExpired()` for refresh tokens, OTPs and invites is never called. |
| AUTH-10 | P3 | Confirmed | Accepting an invite with an existing account ignores `lockedUntil` and the account failure counter. |
| AUTH-11 | P3 | Suspected | `findByUserPersona` ignores membership status, so a removed member may not be able to be invited again. |
| AUTH-12 | P3 | Confirmed | A password reset from the platform host applies the platform minimum length, not the school's. |

### Google login readiness and safe identity linking

Missing today: `User.passwordHash` is required, there is no provider identity table or OAuth code, and registration and invite acceptance require a password. Emails are already trimmed and lowercased.

Constraints any later design must meet (not a design):

- School hosts use host-only cookies, and Google does not allow wildcard redirect URIs. A central callback with a one-time handoff to the school host is likely needed.
- Key identities on the provider's `sub`, not on email. Require `email_verified`.
- Do not silently link a Google identity to an existing password account because the email matches.
- Keep the invite email match, and keep school membership as the only source of school access.

## 5. API contracts

Responses generally use `{success, message, data, meta}`, and errors `{success: false, message, code, errors, details}`.

| ID | Sev | Status | Finding and evidence |
|---|---|---|---|
| API-01 | P0 | Confirmed (static) | **The web app calls routes the API does not have.** `tools/audit-web-endpoints.py` found 209 web calls and 469 API routes. It listed 39 unmatched method and path pairs; two are tool false positives, leaving 37 (Appendix A). Screens depend on several, including family report cards (`/report-cards/me`) and grade entry and publishing (`/grades/bulk`, `/grades/publish`). `docs/frontend/CONTRACT_AUDIT.md` already acknowledges much of this. Not exercised at runtime. The tool is not run in CI. |
| API-02 | P2 | Confirmed | **Shared contracts cover little.** `packages/contracts` is 17 files; 11 of 450 web files import it and the API imports none (by design). `tests/contracts/parity.test.ts` checks selected request shapes, no responses. Response drift would pass CI. |
| API-03 | P2 | Confirmed | **No usable OpenAPI document.** `docs/swagger.yaml` is an obsolete starter wrapped in Markdown, the two Swagger config files are unused, and `docs/api/openapi.yaml` does not exist. `docs/api/OPENAPI_MIGRATION_PLAN.md` (phases A to E) is partly out of date: REM-112 to REM-115 are done. |
| API-04 | P3 | Confirmed | Validation is mixed: 95 of 279 mutating routes have no `validate()` middleware. Many take no body, and some (roles, report cards) validate in the controller, so this is not 95 unvalidated inputs. About 32 module responses call `res.json` directly. |

## 6. Analytics: PR #85 compared with the baseline

PR #85 is a draft targeting `refactor/api` (merge base `f38f4a7`), 71 files, +14954 / −6359. `refactor/modules` is 168 commits past the merge base. The PR was not merged or modified.

### Implemented in the PR (stages 1 to 3)

- `GET /analytics/` `capabilities`, `overview`, `students`, `enrolments`, `staff`, `attendance`, `academics`, `finance`, and `exports/:key` (8 CSV exports).
- Permissions `analytics.view`, `analytics.finance.view`, `analytics.export`, and `platform.analytics.view` (no endpoint yet); role grants; plan limits on date range, lookback and export rows.
- `SchoolTimezoneHistory` with migration `20261121100000_school_timezone_history`.
- Contracts, parity cases, an export limiter, backend docs and 13 test files.

None of this is on `refactor/modules`.

### Missing

Platform analytics (stage 4), the performance, caching and security review (stage 5), admissions analytics, any web UI, and scheduled reports, saved views or PDF export.

### Findings

| ID | Sev | Status | Finding and evidence |
|---|---|---|---|
| AN-01 | P1 | Confirmed | **The PR cannot merge and was not verified by repository CI.** It conflicts in four files under `apps/api/src/generated/public/` and in `tests/events/events.test.ts`. Only GitGuardian ran on the head. (P1 applies if analytics is part of launch.) |
| AN-02 | P2 | Confirmed (drift) | **Permissions need review after rebase.** As read, checks are sound: permission then entitlement, branch filters only narrow, exports re-authorise, and finance also needs `fees.reports.view` at `ALL`. The baseline has since added role revocations for principal and bursar. Existing schools will also need `sync:school-roles` and the plan limits need `sync:registries`. |
| AN-03 | P2 | Suspected | **Query performance risks.** No index for `FeeInvoice.issueDate`, `Grade.classSubjectId/termId` or `Enrolment.createdAt`; one attendance query per branch; collection cohorts aggregate all allocations before filtering by date; a correlated subquery for receipts; eight entitlement lookups per request; no caching; up to 50,000 enrolment rows held in memory. `JournalEntry.entryDate` is indexed. No `EXPLAIN` or load test was run. |
| AN-04 | P2 | Unverified | **Test results.** The author reports 163 analytics tests passing on PostgreSQL 16, with some failures already present on the old base (payroll, payroll transfers, finance settings, subjects, events migration, graduation and student import). Neither claim was checked, and CI skips database suites (INF-02). |
| AN-05 | P3 | Unverified | The timezone migration applies cleanly to an empty copy of the baseline public schema. Its backfill on real data was not tested. A failure in the timezone history hook on school update is only logged. |
| AN-06 | P3 | Confirmed | The export limiter's error has no `code`, unlike other limiter errors. Gateway payments are dated by UTC day, which the PR leaves for a finance owner to decide. |

## 7. Report cards

| ID | Sev | Status | Finding |
|---|---|---|---|
| RC-00 | P1 | Unverified | **The comparison with the proposal was not performed** because the proposal was not available. The capabilities and gaps below come from the code and the review topics in the assignment, not from the proposal. |

### Existing capabilities

| Area | What exists |
|---|---|
| Lifecycle | Cards go draft, published, sent. Unpublish requires a reason. |
| Mark sheets | Draft, submitted, approved, published, locked; reopen with a reason; grading scale frozen at publish. |
| Calculation | Built only from published or locked sheets; a missing subject is not counted as zero; positions handle ties. |
| Publication | Frozen JSON snapshot; a staleness fingerprint blocks publishing outdated cards; publishing incomplete cards needs a separate, audited permission. |
| Content | Teacher and principal remarks; four templates (classic, modern, minimal, plan-gated custom letterhead). |
| Output | HTML preview, cached PDF, queued class PDF, guardian notification. HTML is escaped, and the PDF renderer disables JavaScript and intercepts requests. |
| Access | `ALL`, `BRANCH`, `ASSIGNED`, `OWN`; families are limited to their own children and published cards. |

### Gaps

| ID | Sev | Status | Finding and evidence |
|---|---|---|---|
| RC-01 | P1 | Confirmed | **No revision history.** There is one row per student and term. Unpublish clears `publishedAt` and `publishedById`, and regeneration overwrites the snapshot, so what a family previously saw is lost. The audit log keeps ids and the reason only. Reopening a mark sheet also clears its stamps. |
| RC-02 | P2 | Confirmed | **No approval step for report cards.** Approval exists on mark sheets only, and `REQUIRE_APPROVAL` is a code constant, not a school setting. |
| RC-03 | P2 | Confirmed | **No separation of duties:** the same user can submit, approve and publish a mark sheet if they hold the permissions. |
| RC-04 | P2 | Confirmed | **No template versioning.** Branding, stamp, signature and template are not in the snapshot, so a published card re-renders with current ones. `RENDER_VERSION` is a single code constant. |
| RC-05 | P0 | Confirmed (static) | **Family access works in the API but not from the web pages**, which call routes that do not exist. Part of API-01; not a separate blocker. |
| RC-06 | P2 | Suspected | A class PDF job id is the content hash and finished jobs are retained (500), so a failed job, or one whose cached file was lost, may never render again. |
| RC-07 | P2 | Confirmed (design), Suspected (impact) | Single PDFs render inside the API process (Puppeteer with `--no-sandbox --single-process`, two at a time). Load can affect all API traffic. |
| RC-08 | P3 | Confirmed | The class PDF status lookup is not scoped to school or class. It returns status only. |
| RC-09 | P3 | Suspected | The staleness check and publish are not atomic. |

## 8. Engineering infrastructure

| ID | Sev | Status | Finding and evidence |
|---|---|---|---|
| INF-01 | P0 | Confirmed (scratch emit) | **The production build omits the Prisma clients.** They are committed JavaScript under `apps/api/src/generated`. `build` is plain `tsc` with `rootDir: src`, no `allowJs` and no copy step. A scratch emit (TypeScript 6.0.3; the repository specifies ^5.9) produced no `dist/generated` while built code requires `../../../generated/public/client`, so `start` and `start:worker` would fail. CI never builds the API. |
| INF-02 | P1 | Confirmed | **Database tests do not run in CI.** 27 suites skip because `TEST_DATABASE_URL` is not set, while the run reports `skipped 0`. `scripts/db/verify-*.sh` are not run either. |
| INF-03 | P1 | Confirmed | `main` and `refactor/modules` have no branch protection. |
| INF-04 | P1 | Confirmed (repository) | **No scheduled backups or tested restore** in the repository. `scripts/backup-database.ts` is manual, passes the database URL on the command line and does not create its `backups/` directory. Backups configured at a hosting provider would not be visible here. |
| INF-05 | P2 | Confirmed | The web and dependency audit CI jobs use `continue-on-error`, although both currently pass. |
| INF-06 | P2 | Confirmed | `main` (the default branch) is 219 commits behind `refactor/modules`, and Dependabot has no `target-branch`. |
| INF-07 | P2 | Confirmed (repository) | **No deployment definition:** only `deploy/Caddyfile.example` and a host forwarding check. No Dockerfile, process manager, delivery pipeline or rollback procedure. The compose file is for development. |
| INF-08 | P2 | Confirmed | `/api/v1/health` sits behind the global limiter and tenant resolution (`app.ts` lines 54, 75, 80), so frequent probes can be limited and a raw IP host returns 404. |
| INF-09 | P2 | Confirmed | Redis configuration accepts host and port only, with no password or TLS. |
| INF-10 | P2 | Confirmed | `worker.ts` has no graceful shutdown, so a deploy can interrupt jobs. |
| INF-11 | P3 | Confirmed | `.env.example` is nearly empty, and the development example lacks `TRUST_PROXY` and `RATE_LIMIT_STORE`. |
| INF-12 | P3 | Confirmed | `npm audit --omit=dev` reports one low advisory (`minimatch`, GHSA-3924-r96c-gp9w). Development dependencies are not audited. |
| INF-13 | P3 | Confirmed | Unused dependencies: `bcryptjs`, `swagger-ui-express`, `express-async-handler`, `slugify`, and `mongoose` (used only by a dead connection file). |
| INF-14 | P3 | Confirmed | No API lint or coverage step; CI actions on v4 raise a Node 20 deprecation warning. |
| INF-15 | P3 | Confirmed | A 10 MB JSON and form body limit applies before authentication (`app.ts` lines 62 and 63). |

## 9. Suggested order of attention

1. INF-01 and API-01 (launch blockers).
2. INF-02 and INF-03, so later fixes are verified and reviewed.
3. DB-01 and INF-04, before real school data exists.
4. AUTH-01 and RC-01, before the first school goes live.
5. Supply the proposal (RC-00), and decide whether analytics is in launch scope before rebasing PR #85.

## Appendix A: web calls with no matching API route

| Area | Calls |
|---|---|
| Grades | `GET /grades/config`, `PUT /grades/config`, `GET /grades/me`, `GET /grades/my-children`, `POST /grades`, `PUT /grades/{}`, `POST /grades/bulk`, `POST /grades/publish` |
| Report cards | `GET /report-cards/me`, `GET /report-cards/my-children`, `GET /report-cards/bulk-status/{}`, `POST /report-cards`, `POST /report-cards/bulk`, `PUT /report-cards/{}`, `POST /report-cards/{}/send` |
| Fees | `DELETE /fees/invoice-items/{}`, `PUT /fees/invoice-items/{}`, `GET /fees/defaulters`, `POST /fees/defaulters/ping`, `PATCH /fees/invoices/{}/waive`, `POST /fees/invoices/bulk`, `POST /fees/invoices/class`, `POST /fees/invoices/copy-from-class`, `POST /fees/invoices/{}/record-payment` |
| Students | `DELETE /students/{}`, `POST /students/batch`, `POST /students/bulk-create` |
| Platform admin | `GET /super-admin/stats`, `GET /super-admin/stats/mrr-trend`, `GET /super-admin/users`, `DELETE /super-admin/users/{}`, `GET /super-admin/schools/{}/activity`, `POST /super-admin/schools/{}/impersonate`, `POST /super-admin/schools/{}/reset-admin-password`, `PUT /feedback/{}` |
| Other | `PATCH /notifications/{}/read` (the API has `/me/:recipientId/read`), `POST /school/settings/letterhead` (the API has `/school-settings/letterhead`) |

The tool also listed `POST /grades/sheets/{}/{}` (a dynamic path) and `GET feedback` (missing leading slash only). Both are excluded.
