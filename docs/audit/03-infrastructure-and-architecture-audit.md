# SchoolOS: Infrastructure and Architecture Audit

| | |
|---|---|
| Date | 2026-12-07, revised 2026-12-08 after review |
| Baseline | `refactor/modules` at `fadad1b917e3c613688171a920102084c329fe27` |
| Compared | Analytics PR #85, head `f6fe16e` |
| Scope | Database, authentication, API contracts, analytics, report cards, engineering infrastructure |
| Nature | Read-only. No application code, schema, migration or existing branch was changed. |

## 1. Summary

The core design is careful in many places: one PostgreSQL schema per school, resumable provisioning, hashed and rotating tokens, and a well guarded report card publish step. Migrations replay cleanly on an empty database and CI is green.

No P0 finding is established. Three findings are P1:

- **INF-01:** the production API build omits the generated Prisma clients, so the built server is not expected to start.
- **DB-01:** a failed tenant migration run still exits as success.
- **RC-01:** unpublishing and regenerating a report card destroys what was previously published.

The web app also makes calls that match no API route (API-01: 38 call sites, 37 distinct method and path pairs). This is P2 under the severity definitions below, with a release impact to be decided (section 9). It has not been reproduced at runtime.

**The report card proposal comparison is still outstanding.** The review says the "Academic Reporting & Results Management" proposal was supplied separately, but its text has not reached this audit (RC-00). No proposal requirement is stated or assumed anywhere in this report.

Severity uses the definitions in `docs/backend/BACKEND_REMEDIATION_REGISTER.md` ("Prioritization"), the same ones the frontend audit (PR #96) uses.

| Severity | Meaning |
|---|---|
| P0 | Confirmed cross-tenant exposure, privilege escalation, data corruption or production outage |
| P1 | Confirmed privacy or authorisation defect, material integrity risk, or blocking migration defect. A confirmed build defect that blocks deployment is also placed here (an extension of the register's wording) |
| P2 | Unsupported permission contract, inconsistent business behaviour, or missing safeguards or tests with plausible impact |
| P3 | Maintainability, documentation or lower-impact consistency improvement |

| Status | Meaning |
|---|---|
| Confirmed | Shown by code, configuration, schema, CI logs or a reproduction here |
| Suspected | The code points to it, but the effect was not reproduced |
| Unverified | Could not be checked |

Sections 3 and 4 give the **defect** (what the code or schema does) and its **operational impact** (what could happen in use) separately, each with its own status. No operational impact in those two sections was observed in a running system.

### Changes in this revision

| Item | Before | Now | Reason |
|---|---|---|---|
| API-01, RC-05 | P0 | P2 | Static mismatch, no runtime check; exposes no data and is not an observed outage |
| API-01 count | "37 routes" | 38 call sites, 37 distinct pairs | Reconciled with PR #96 (section 5) |
| INF-01 | P0 | P1 | Same standard: nothing is deployed, so there is no production outage; the build defect itself is confirmed |
| AUTH-01 | P1 | P2 | The setting is confirmed, the impact is only suspected |
| INF-02, INF-03, INF-04 | P1 | P2 | Missing safeguards |
| AN-01 | P1 | P2 | Concerns an unmerged draft, not a baseline defect |
| RC-00 | P1 | No severity | An open audit item, not a product defect |
| DB-02 | Defect only | Adds that the duplicate-name fallback in the code can no longer fire | Further checking |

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

| ID | Sev | Defect (evidence) | Defect status | Operational impact | Impact status |
|---|---|---|---|---|---|
| DB-01 | P1 | **Tenant migration failures exit as success.** `scripts/apply-migration-to-existing-schools.ts` only logs a per-school failure (line 80) and ends with `process.exit(0)` (line 90). It takes no lock, and `getAppliedMigrations` has a bare `catch` (line 17). | Confirmed | A deploy could continue with schools on different schemas, or two runs could overlap. | Suspected |
| DB-02 | P2 | **Term uniqueness was dropped.** `20261027100000_unique_names` creates unique `Term(sessionId, name)`; `20261029223737_updates_in_models` drops it, and the schema does not declare it. No index leads on `Term.sessionId`. `session-commands.usecases.ts` checks the name before writing (line 68) and also catches a unique violation (line 74) that the database can no longer raise. | Confirmed | Two concurrent requests could create terms with the same name. A term date or overlap rule may block some cases. | Suspected |
| DB-03 | P2 | **Hand-written constraints are invisible to Prisma.** Expression and partial unique indexes (for example `Guardian_email_lower_key`, `FeeInvoice_student_structure_live_key`, `PayrollRun_one_live_per_month`, `PaymentAttempt_one_pending_checkout`) and 55 tenant `CHECK` constraints exist only in SQL. | Confirmed | A later generated migration could remove or miss them without a schema diff showing it. DB-02 may be an instance. | Suspected |
| DB-04 | P2 | **One pool per school.** `prisma.client.ts` holds a public pool (max 20) plus a pool (max 5) per school, never removed from the map. Idle connections close. | Confirmed | About 16 busy schools in one process could reach PostgreSQL's default limit of 100. No load test. | Suspected |
| DB-05 | P3 | **Foreign keys without a leading index:** 3 of 31 public (`Invite.sentById`, `Subscription.couponId`, `SubscriptionInvoice.planId`) and 29 of 137 tenant (for example `ClassSubject.staffId/subjectId/termId`, `Enrolment.classId/termId`, `Grade.classSubjectId/termId`, `StudentGuardian.guardianId`). | Confirmed | Slower joins and deletes as data grows. Not measured. | Unverified |
| DB-06 | P3 | **Many `*Id` columns have no foreign key** (35 public, 124 tenant). Many cross schemas by design. Some do not, for example `Invite.schoolId`, `RefreshToken.schoolId`, `Budget.sessionId`, `Expense.branchId/termId`, `Payslip.staffId`, `StaffLoan.staffId`, `Student.graduatedTermId`. | Confirmed | Orphan rows are possible. None were looked for in real data. | Unverified |
| DB-07 | P3 | `scripts/backfill-migration-tracking.ts` uses the cutoff `20260805000000_add_class_teacher`, which does not exist (the real one is `20260825170812`). The builder log still tells the operator to run it. | Confirmed | An operator following the log could not complete the backfill. Script not run. | Suspected |
| DB-08 | P3 | `School.customDomain` is neither unique nor indexed, and the resolver uses `findFirst`. No application path sets it yet. | Confirmed | Two schools with one domain would resolve unpredictably once domains can be set. | Suspected |
| DB-09 | P3 | Two pairs of tenant migrations share a timestamp (`20261027090000`, `20261031090000`). | Confirmed | Order depends on the rest of the folder name. The replay succeeded. | Unverified |

## 4. Authentication

### Architecture

A `User` is global (public schema). School access comes from a membership in that school's schema, with RBAC scopes `ALL`, `BRANCH`, `ASSIGNED` and `OWN`. Access tokens last 15 minutes; refresh tokens are stored as HMAC hashes and rotated.

### What works well

Reuse detection with family revocation (10 second grace), dummy bcrypt comparison and generic errors, atomic OTP attempt limits (5, with a 60 second cooldown), single-use impersonation tickets with a 60 minute cap, no password change or persona switch while impersonating, `httpOnly` host-only `SameSite=Lax` cookies, trust-proxy validation, session list and revoke, role delegation limits, and a per email and IP login limiter (5 per 15 minutes).

### Findings

AUTH-02 and AUTH-04 are held at P2 rather than P1: the first needs 20 failures and distributed guessing to matter, and the second needs an invite permission that no default non-admin role has. A reviewer who treats either as a confirmed authorisation defect would raise it to P1.

| ID | Sev | Defect (evidence) | Defect status | Operational impact | Impact status |
|---|---|---|---|---|---|
| AUTH-01 | P2 | **Global limit of 100 requests per 15 minutes per IP** (`rate-limit.middleware.ts` line 23, applied in `app.ts` line 54). | Confirmed | A school behind one NAT would share it. If `TRUST_PROXY` is unset behind a proxy, all users could share one address. | Suspected |
| AUTH-02 | P2 | **Account lock reveals a correct password.** `login.usecase.ts` checks `lockedUntil` (line 80) after the password comparison: a wrong password returns `INVALID_CREDENTIALS`, a right one `ACCOUNT_LOCKED`. The failure count does not decay until a successful login. | Confirmed | Distributed guessing could continue during a lock. | Suspected |
| AUTH-03 | P2 | **One OTP limiter counter (5 per 15 minutes per IP)** is shared by verify email, resend, forgot password and reset password. | Confirmed | A normal recovery could exhaust it, more so on a shared school network. | Suspected |
| AUTH-04 | P2 | **Guardian and student invites are not bound to the record's email.** `send-invite.usecase.ts` checks the email only for staff records. It requires `users.invite`. The guardians module's own invite route uses the stored email. | Confirmed | A permitted user could, by mistake or on purpose, link a guardian or student record to another address. | Suspected |
| AUTH-05 | P2 | **Invite acceptance is not atomic.** `linkPersonaEntity` sets `record.userId` before the membership and school link are created. The error path only releases the invite and deletes a new user. | Confirmed | A failure part way could leave a record that cannot be linked again, or an orphan membership. | Suspected |
| AUTH-06 | P2 | **No multi-factor authentication**, including for platform admins who can impersonate. The `security.two_factor` feature is inactive. | Confirmed | A stolen admin password would be enough to sign in. | Suspected |
| AUTH-07 | P2 | **Not ready for Google login** (see below). | Confirmed | None today; it affects future work. | Unverified |
| AUTH-08 | P3 | Access tokens stay valid for up to 15 minutes after logout or password reset. The permission cache is 15 seconds and `invalidate()` affects one process only. | Confirmed | A removed or compromised session keeps access briefly. | Suspected |
| AUTH-09 | P3 | `deleteExpired()` for refresh tokens, OTPs and invites is never called. | Confirmed | Those tables grow without limit. | Suspected |
| AUTH-10 | P3 | Accepting an invite with an existing account ignores `lockedUntil` and the account failure counter. | Confirmed | A second route for password guessing, limited to holders of an invite. | Suspected |
| AUTH-11 | P3 | `findByUserPersona` ignores membership status. | Confirmed | A removed member might not be able to be invited again. | Suspected |
| AUTH-12 | P3 | A password reset from the platform host applies the platform minimum length, not the school's. | Confirmed | A password shorter than the school's rule could be set. | Suspected |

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
| API-01 | P2 | Confirmed (static), runtime Unverified | **Web calls that match no API route:** 38 call sites, 37 distinct method and path pairs (Appendix A), out of 209 detected calls against 469 API routes. According to PR #96, 31 of the 38 are reached from a page and 7 are not (not re-checked here in full). Reached ones include `/report-cards/me` and `/grades/publish`. Several have a replacement under another path or method, so a mismatch does not mean the capability is missing from the API. `docs/frontend/CONTRACT_AUDIT.md` already acknowledges much of this. The comparison tool is not run in CI. |
| API-02 | P2 | Confirmed | **Shared contracts cover little.** `packages/contracts` is 17 files; 11 of 450 web files import it and the API imports none (by design). `tests/contracts/parity.test.ts` checks selected request shapes, no responses. Response drift would pass CI. |
| API-03 | P2 | Confirmed | **No usable OpenAPI document.** `docs/swagger.yaml` is an obsolete starter wrapped in Markdown, the two Swagger config files are unused, and `docs/api/openapi.yaml` does not exist. `docs/api/OPENAPI_MIGRATION_PLAN.md` (phases A to E) is partly out of date: REM-112 to REM-115 are done. |
| API-04 | P3 | Confirmed | Validation is mixed: 95 of 279 mutating routes have no `validate()` middleware. Many take no body, and some (roles, report cards) validate in the controller, so this is not 95 unvalidated inputs. About 32 module responses call `res.json` directly. |

### Reconciliation with PR #96 (head `ddbd293`)

Both audits use the same baseline and found the same set. They count different units.

| Step | Entries |
|---|---|
| `tools/audit-web-endpoints.py` output (one per file, method and path) | 40 |
| Less `POST /grades/sheets/{}/{}`, a path built at runtime (false positive in both audits) | 39, the calls PR #96 lists as U01 to U39 |
| Less `GET feedback`, no leading slash only (false positive in both audits) | **38 call sites**, PR #96's figure |
| Count each method and path once | **37 distinct pairs**, this report's figure |

The whole difference is `POST /super-admin/schools/{}/impersonate`, written in two service files: `features/super-admin/services/school-management.api.ts:47` (PR #96 U34, no caller) and `features/super-admin/services/super-admin.api.ts:20` (U35, used by `ImpersonateButton`). A script comparing PR #96's table with the tool output found no other difference. PR #96 also states the 37.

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
| AN-01 | P2 | Confirmed | **The PR cannot merge and was not verified by repository CI.** It conflicts in four files under `apps/api/src/generated/public/` and in `tests/events/events.test.ts`. Only GitGuardian ran on the head. |
| AN-02 | P2 | Confirmed (drift) | **Permissions need review after rebase.** As read, checks are sound: permission then entitlement, branch filters only narrow, exports re-authorise, and finance also needs `fees.reports.view` at `ALL`. The baseline has since added role revocations for principal and bursar. Existing schools will also need `sync:school-roles` and the plan limits need `sync:registries`. |
| AN-03 | P2 | Suspected | **Query performance risks.** No index for `FeeInvoice.issueDate`, `Grade.classSubjectId/termId` or `Enrolment.createdAt`; one attendance query per branch; collection cohorts aggregate all allocations before filtering by date; a correlated subquery for receipts; eight entitlement lookups per request; no caching; up to 50,000 enrolment rows held in memory. `JournalEntry.entryDate` is indexed. No `EXPLAIN` or load test was run. |
| AN-04 | P2 | Unverified | **Test results.** The author reports 163 analytics tests passing on PostgreSQL 16, with some failures already present on the old base (payroll, payroll transfers, finance settings, subjects, events migration, graduation and student import). Neither claim was checked, and CI skips database suites (INF-02). |
| AN-05 | P3 | Unverified | The timezone migration applies cleanly to an empty copy of the baseline public schema. Its backfill on real data was not tested. A failure in the timezone history hook on school update is only logged. |
| AN-06 | P3 | Confirmed | The export limiter's error has no `code`, unlike other limiter errors. Gateway payments are dated by UTC day, which the PR leaves for a finance owner to decide. |

## 7. Report cards

### 7.1 Proposal comparison: outstanding

| ID | Sev | Status | Open item |
|---|---|---|---|
| RC-00 | None (audit gap, not a product defect) | Unverified | **The "Academic Reporting & Results Management" proposal has not been compared.** It was reported as supplied separately, but it was not in the audit request or the review comments, no file was attached to this audit session, and no file with a matching name was found on any remote branch. |

Until it is compared, this section cannot say which proposed capabilities are missing. Section 7.2 records what exists. Section 7.3 records weaknesses found by reading the code against the topics named in the assignment (approval, revision history, template versioning, publication, family access). **Items in 7.3 are not proposal requirements**, and their severities may change after the comparison.

### 7.2 Existing capabilities (confirmed by reading code; not exercised at runtime)

| Area | What exists |
|---|---|
| Lifecycle | Cards go draft, published, sent. Unpublish requires a reason. |
| Mark sheets | Draft, submitted, approved, published, locked; reopen with a reason; grading scale frozen at publish. |
| Calculation | Built only from published or locked sheets; a missing subject is not counted as zero; positions handle ties. |
| Publication | Frozen JSON snapshot including attendance; a staleness fingerprint blocks publishing outdated cards; publishing incomplete cards is audited. |
| Content | Teacher and principal remarks; four templates (classic, modern, minimal, plan-gated custom letterhead) with school branding. |
| Output | HTML preview, cached PDF, queued class PDF, guardian notification. HTML is escaped, and the PDF renderer disables JavaScript and intercepts requests. |
| Access | API scopes `ALL`, `BRANCH`, `ASSIGNED`, `OWN`; families are limited to their own children and published cards. |

`docs/REPORT_CARDS_NOTES.md` lists these as out of scope for the current implementation: automatic publishing, student photos on cards, school-defined template layouts, and pushing a finished class PDF to the requester. This is the implementers' note, not the proposal.

### 7.3 Weaknesses in the existing implementation

| ID | Sev | Status | Finding and evidence |
|---|---|---|---|
| RC-01 | P1 | Confirmed | **No revision history.** There is one row per student and term. Unpublish clears `publishedAt` and `publishedById`, and regeneration overwrites the snapshot, so what a family previously saw is lost. The audit log keeps ids and the reason only. Reopening a mark sheet also clears its stamps. |
| RC-02 | P2 | Confirmed | **No approval step for report cards.** Approval exists on mark sheets only, and `REQUIRE_APPROVAL` is a code constant, not a school setting. |
| RC-03 | P2 | Confirmed | **No separation of duties:** the same user can submit, approve and publish a mark sheet if they hold the permissions. |
| RC-04 | P2 | Confirmed | **No template versioning.** Branding, stamp, signature and template choice are not in the snapshot, so a published card re-renders with current ones. `RENDER_VERSION` is a single code constant. |
| RC-05 | P2 | Confirmed (static), runtime Unverified | **Family web pages call report card routes the API does not have** (`/report-cards/me`, `/report-cards/my-children`). The API offers `GET /report-cards` with `OWN` scope instead. Part of API-01. |
| RC-06 | P2 | Suspected | A class PDF job id is the content hash and finished jobs are retained (500), so a failed job, or one whose cached file was lost, may not render again until it leaves the queue. |
| RC-07 | P2 | Confirmed (design), impact Suspected | Single PDFs render inside the API process (Puppeteer with `--no-sandbox --single-process`, two at a time). Load could affect other API traffic. |
| RC-08 | P3 | Confirmed | The class PDF status lookup is not scoped to school or class. It returns status only. |
| RC-09 | P3 | Suspected | The staleness check and publish are not atomic. |

## 8. Engineering infrastructure

| ID | Sev | Status | Finding and evidence |
|---|---|---|---|
| INF-01 | P1 | Confirmed (scratch emit); built server not run | **The production build omits the Prisma clients.** Both generators are `prisma-client-js` writing JavaScript to `apps/api/src/generated`. `prebuild` regenerates them there, then `build` runs plain `tsc` with `rootDir: src`, no `allowJs` and no copy step. A scratch emit (TypeScript 6.0.3; the repository specifies ^5.9) produced no `dist/generated` while built code requires `../../../generated/public/client`, so `start` and `start:worker` are expected to fail. CI never builds the API. |
| INF-02 | P2 | Confirmed | **Database tests do not run in CI.** 27 suites skip because `TEST_DATABASE_URL` is not set, while the run reports `skipped 0`. `scripts/db/verify-*.sh` are not run either. |
| INF-03 | P2 | Confirmed | `main` and `refactor/modules` have no branch protection. |
| INF-04 | P2 | Confirmed (repository) | **No scheduled backups or tested restore** in the repository. `scripts/backup-database.ts` is manual, passes the database URL on the command line and does not create its `backups/` directory. Backups configured at a hosting provider would not be visible here. |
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

## 9. Release impact and suggested order

Severity above describes the defect. Whether something must be fixed before the first school goes live is a separate decision for the product owner. Suggested order:

1. **INF-01** (P1): without it the API cannot be deployed from `build`.
2. **API-01 and RC-05** (P2): run the affected screens against a live API first, then decide which block release. Grade publishing and family report cards are the likeliest.
3. **INF-02 and INF-03** (P2), so later fixes are verified and reviewed.
4. **DB-01** (P1) and **INF-04** (P2), before real school data exists.
5. **RC-01** (P1) and **AUTH-01** (P2), before the first school goes live.
6. Provide the proposal text (RC-00), and decide whether analytics is in launch scope before rebasing PR #85.

## Appendix A: the 37 distinct web calls with no matching API route

| Area | Calls |
|---|---|
| Grades | `GET /grades/config`, `PUT /grades/config`, `GET /grades/me`, `GET /grades/my-children`, `POST /grades`, `PUT /grades/{}`, `POST /grades/bulk`, `POST /grades/publish` |
| Report cards | `GET /report-cards/me`, `GET /report-cards/my-children`, `GET /report-cards/bulk-status/{}`, `POST /report-cards`, `POST /report-cards/bulk`, `PUT /report-cards/{}`, `POST /report-cards/{}/send` |
| Fees | `DELETE /fees/invoice-items/{}`, `PUT /fees/invoice-items/{}`, `GET /fees/defaulters`, `POST /fees/defaulters/ping`, `PATCH /fees/invoices/{}/waive`, `POST /fees/invoices/bulk`, `POST /fees/invoices/class`, `POST /fees/invoices/copy-from-class`, `POST /fees/invoices/{}/record-payment` |
| Students | `DELETE /students/{}`, `POST /students/batch`, `POST /students/bulk-create` |
| Platform admin | `GET /super-admin/stats`, `GET /super-admin/stats/mrr-trend`, `GET /super-admin/users`, `DELETE /super-admin/users/{}`, `GET /super-admin/schools/{}/activity`, `POST /super-admin/schools/{}/impersonate`, `POST /super-admin/schools/{}/reset-admin-password`, `PUT /feedback/{}` |
| Other | `PATCH /notifications/{}/read` (the API has `/me/:recipientId/read`), `POST /school/settings/letterhead` (the API has `/school-settings/letterhead`) |

The tool also listed `POST /grades/sheets/{}/{}` (a dynamic path) and `GET feedback` (missing leading slash only). Both are excluded. `POST /super-admin/schools/{}/impersonate` is one pair with two call sites (section 5).
