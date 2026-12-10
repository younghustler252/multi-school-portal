# 04 — CI, Dependency, Secrets and Configuration Audit

| | |
|---|---|
| Owner | Audit coordinator (master audit workstream) |
| Repository | `younghustler252/multi-school-portal` |
| Baseline | `refactor/modules` at `fadad1b` (merge of PR #94) |
| Audit date | 2026-12-08 |
| Mode | Read-only. Only files under `docs/audit/` were added. No application code, schema, migration, test, workflow or config was changed. |
| Companion reports | `02-frontend-audit.md` (PR #96), `03-infrastructure-and-architecture-audit.md` (PR #95) |

## 1. Scope and method

Assigned gaps: (a) CI and dependency audit, (b) committed-secrets scan, (c) configuration/deploy files. Documentation verification is in `05-documentation-verification.md`.

**Evidence labels** follow the audit brief. *Confirmed*: read the exact source lines or got the result from a tool or API call. *Suspected*: follows from what was read but was not reproduced. *Unverified*: not checked.

**Severity** uses the brief (P0–P3). Where PR #95 and PR #96 used the narrower definitions in `docs/backend/BACKEND_REMEDIATION_REGISTER.md`, this is noted in the master index (section 7).

### What was done

| # | Check | Method | Result |
|---|---|---|---|
| 1 | CI definition | Read `.github/workflows/ci.yml`, `.github/dependabot.yml` | Section 3 |
| 2 | CI outcome at the baseline | GitHub REST API: `actions/runs`, run `jobs`, `commits/refactor/modules/check-runs` | Section 3.2 |
| 3 | Branch protection | REST API `branches/{name}` (`protected` flag) | `false` for `main` and `refactor/modules` |
| 4 | Dependabot alerts | REST API `dependabot/alerts` | HTTP 403, "Dependabot alerts are disabled for this repository" |
| 5 | Manifests and lockfile | Read 4 `package.json` files. Parsed `package-lock.json` (read-only Python) | Section 4 |
| 6 | Unused dependencies | Searched `apps/api/src`, `apps/api/scripts`, `apps/web/src` for imports | Section 4.3 |
| 7 | Secrets, current tree | Pattern search of every tracked file except `package-lock.json` and `apps/api/src/generated` | Section 5 |
| 8 | Secrets, history | Deepened the clone (646 commits reachable from `refactor/modules`) and ran `git log -G<patterns>`; listed every env/key-like file ever added | Section 5 |
| 9 | Environment examples | Compared variables in `apps/api/src/config/env.ts` with the four `.env*.example` files | Section 6 |
| 10 | Static test gating | Searched `apps/api/tests` and `apps/web` for skip/todo/only and `test-database` imports | Section 7 |

### What was not done

- **No test, typecheck, lint, build or `npm audit` was run by the coordinator.** `node_modules` is not installed in this environment, package installs are refused, there is no PostgreSQL server and no Docker daemon. All pass/fail statements below come from GitHub Actions (read through the REST API) or from the other audit reports and are labelled *reported*.
- **`npm audit` was not run** (no registry access). The single low advisory reported by PR #95 (INF-12) is not independently reproduced.
- **Secret scanning is pattern-based.** It cannot prove the absence of every secret. It covers history reachable from `refactor/modules` only, not other branches, and excludes the lockfile and generated Prisma clients.
- No GitHub organisation or repository settings beyond the REST calls above (for example required reviewers, secret scanning, environments) were visible.

## 2. Summary

- **No committed secret was found** in the current tree or in the history reachable from `refactor/modules` (section 5). Every credential-shaped match is a placeholder or local development default.
- **CI is green at the baseline** (`api`, `web`, `audit` jobs all succeeded on `fadad1b`), but green does not cover what the user cares about most: the API test job has no PostgreSQL service, so 27 database-backed suites are skipped (corroborates INF-02), and the API build is never exercised (INF-01). *(Historical, baseline `fadad1b`: the database-test gap was closed by PR #100; branch protection is still outstanding. See the update note in section 3.)*
- **Nothing enforces CI.** Neither `main` nor `refactor/modules` is protected, and Dependabot security alerts are disabled (new: DEP-01).
- **New dependency findings** are minor but real: a web component imports an unrelated npm package named `cn` instead of the project's own helper (DEP-02); `overrides` in a workspace manifest is not where npm reads them (DEP-03).
- **Dev-only compose file** publishes PostgreSQL and Redis on all interfaces with default credentials (CFG-01).

## 3. CI review

> **Update 2026-12-10.** Sections 3.2 and 3.3 describe baseline `fadad1b` and are kept as **historical evidence**. PR #100 (merged into `refactor/modules` as `b302df9`) changed the CI described here: the `api` job now has PostgreSQL 16 and Redis services, a dedicated disposable `schoolos_test` database, public-migration and Prisma-drift checks, `timeout-minutes: 30`, and it runs the database-backed suites. **CI-02 is resolved:** 2,140 API tests passed, 0 failed, 0 skipped (PR run #454, push run #455; count read from the CI log by the reviewer, job conclusions confirmed through the REST API). **Still open:** CI-01 (branch protection; re-read 2026-12-10: `protected: false` on `main` and `refactor/modules`, rulesets list empty) and CI-04 (`web` and `audit` still have `continue-on-error: true`). CI-07 is only partly addressed (CI uses PostgreSQL 16; the development compose file was not re-checked in this update).

### 3.1 What the workflow does (read from `.github/workflows/ci.yml`)

| Job | Steps | Blocking? |
|---|---|---|
| `api` | `npm ci`; `prisma:generate`; fail if committed clients differ (`git diff --exit-code -- apps/api/src/generated`); `typecheck`; `npm test` (Redis service only, 20 min timeout) | Yes (job fails the run) |
| `web` | `npm ci`; `test`; `typecheck`; `lint`; `build` | **No**: `continue-on-error: true` (line 39) |
| `audit` | `npm ci`; `npm audit --omit=dev --audit-level=high` | **No**: `continue-on-error: true` (line 55) |

Triggers: `push` to `main` and `refactor/modules`; every `pull_request`. `concurrency` cancels superseded runs.

### 3.2 What happened at the baseline (measured through the GitHub REST API)

| Run | Event | Conclusion |
|---|---|---|
| 2026-12-06 17:28 `fadad1b` | push | success |
| 2026-12-06 07:46 `ce7c827` | push | cancelled (superseded) |
| 2026-11-15 `03d4d43` | push | failure |
| 2026-11-13 and earlier (5 runs) | push | cancelled (superseded) |

Check runs on `fadad1b`: `api` success, `web` success, `audit` success. Step-level results for the latest run: `Committed Prisma clients are up to date`, `typecheck`, `npm test` (API) all `success`; web `test`, `typecheck`, `lint`, `build` all `success`.

**What a green run does and does not show.** The API `npm test` step passes, but `ci.yml` provides no PostgreSQL and sets no `TEST_DATABASE_URL`, so every database-backed suite is skipped (section 7). Per PR #95 the logged result was 1,918 API tests passed and 0 failed; that is the reported CI figure and was not reproduced here. A green API job therefore says nothing about migrations, tenant isolation or concurrency behaviour on a real database.

### 3.3 Findings

| ID | Sev | Status | Finding | Evidence |
|---|---|---|---|---|
| CI-01 | P2 | Confirmed | **Merging is not gated by CI.** `main` and `refactor/modules` report `protected: false`. Corroborates INF-03. | REST `branches/main`, `branches/refactor/modules` |
| CI-02 | P2 | Confirmed | **Green CI does not run the database tests.** 27 describe-level suites use `{ skip: dbTestsEnabled ? false : skipReason }`; 29 test files import `tests/helpers/test-database.ts`. CI has no PostgreSQL service. Corroborates INF-02 (27). `docs/TESTING_GUIDE.md` line 39 warns about this, but the runner's summary does not make the skips prominent. | `ci.yml` lines 15–17 (Redis only), 35 (comment on skips); `tests/helpers/test-database.ts:22,47`; section 7 |
| CI-03 | P2 | Confirmed | **Gaps in what CI runs:** no API build (INF-01), no API lint, no migration replay, no `tools/audit-web-endpoints.py` run, no `scripts/db/verify-*.sh` run, no contract/OpenAPI drift check. `packages/contracts` has no `typecheck` script of its own; it is compiled only through the web app's imports. | `ci.yml`; `packages/contracts/package.json` |
| CI-04 | P2 | Confirmed | **Two of three jobs are advisory.** `web` and `audit` use `continue-on-error`. Both pass today, so removing the flag costs nothing. Corroborates INF-05 and frontend finding F06. | `ci.yml` lines 39, 55 |
| CI-05 | P3 | Confirmed | **Workflow hardening is absent.** No `permissions:` block (default token scope depends on repository settings, which were not visible) and actions are pinned to mutable tags (`@v4`), not commit SHAs. | `ci.yml` lines 22–23, 41–42, 57–58 |
| CI-06 | P3 | Confirmed | **No ownership files.** `.github/` contains only `dependabot.yml` and `workflows/`: no `CODEOWNERS`, no pull-request template. | directory listing |
| CI-07 | P3 | Confirmed | **Different PostgreSQL versions.** The development compose file uses `postgres:15`; PR #95 replayed migrations on PostgreSQL 16; the CI workflow starts no PostgreSQL. No pinned production version is documented in the repository. | `docker-compose.yml`; PR #95 section 2 |

**Dependabot configuration** (`.github/dependabot.yml`): npm at `/` weekly (5 open PRs, one grouped minor/patch update) and GitHub Actions monthly. PR #95 INF-06 notes there is no `target-branch`, so updates target the default branch `main`, which is far behind `refactor/modules` (commit count not re-verified here; two Dependabot PRs, #80 and #93, targeted `main` and were closed).

## 4. Dependency review

### 4.1 Manifests and lockfile (confirmed by reading and parsing)

- npm workspaces: `apps/api` (`@schoolos/api`), `apps/web` (`@schoolos/web`), `packages/contracts` (`@schoolos/contracts`). `engines.node >=22`, `.nvmrc` = 22.
- `package-lock.json`: lockfile version 3, 1,055 entries. Every resolved package comes from `registry.npmjs.org` over HTTPS and has an integrity hash. No git, file or HTTP dependencies. Three workspace links.
- Single resolved versions of the main packages: `next 16.4.6`, `react 19.2.4`, `typescript 5.9.3`, `zod 4.6.7`, `helmet 8.2.0`, `puppeteer 25.16.0`, `prisma 7.10.1`.
- Ten packages declare install scripts: `@prisma/engines`, `@scarf/scarf`, `bcrypt`, `esbuild`, `fsevents` (optional, macOS), `msgpackr-extract`, `msw`, `prisma`, `puppeteer`, `unrs-resolver`.
- **Verification caveat for PR #95 INF-01.** PR #95 emitted the API with TypeScript 6.0.3 in a scratch directory, but the lockfile resolves TypeScript 5.9.3 (`^5.9.3`). The structural cause it reports (`tsconfig.base.json` and `apps/api/tsconfig.json` set no `allowJs`, `rootDir` is `src`, and the Prisma clients are JavaScript under `src/generated`) does not depend on the compiler version, so the conclusion is consistent. The emit itself was not re-run here.

### 4.2 Findings

| ID | Sev | Status | Finding | Evidence |
|---|---|---|---|---|
| DEP-01 | P2 | Confirmed | **Dependabot security alerts are disabled** for the repository. Together with the non-blocking, production-only `npm audit` job (CI-04, INF-12) no vulnerability signal is enforced and development dependencies are never audited. | REST `dependabot/alerts`: HTTP 403 "Dependabot alerts are disabled" |
| DEP-02 | P3 | Confirmed (wrong import); effect Unverified | **A UI component imports the wrong `cn`.** `apps/web/src/components/ui/checkbox.tsx:4` has `import { cn } from "cn"`, which resolves to the unrelated npm package `cn@0.3.3` declared in `apps/web/package.json`. The project's helper is `apps/web/src/lib/utils.ts` (`twMerge(clsx(...))`). The third-party package's behaviour was not inspected, so class merging in this one component may differ; it is also an unneeded dependency. This is a frontend file; recorded here because it is a dependency issue. Referred to the frontend owner. | `checkbox.tsx:4`; `lib/utils.ts`; lockfile entry `cn 0.3.3`; no other file imports `"cn"` |
| DEP-03 | P3 | Confirmed (moot today) | **`overrides` in a workspace manifest.** `apps/api/package.json` has `"overrides": {"@hono/node-server": "^1.19.13"}`. The package is not in the lockfile at all, so the override currently does nothing. npm documents `overrides` as a root-manifest field; this placement should not be relied on. The root `overrides` (`effect`, `glob`/`minimatch`) are the effective ones. npm's workspace behaviour was not tested here. | `apps/api/package.json`; lockfile search |
| DEP-04 | P3 | Confirmed (unused); removal impact Unverified | **Unused dependencies, independently confirmed.** No import found for `bcryptjs`, `swagger-ui-express`, `express-async-handler`, `slugify`. `mongoose` appears only in `apps/api/src/infrastructure/database/mongodb/connection.ts`. Matches INF-13. Both `bcrypt` and `bcryptjs` are declared; only `bcrypt` is imported (`password.service.ts`). | search of `apps/api/src`, `scripts`, `apps/web/src` |
| DEP-05 | P3 | Suspected | **Legacy type stub.** `@types/helmet@0.0.48` is declared although `helmet@8` ships its own types. Likely removable; not tried. | `apps/api/package.json`; lockfile |
| DEP-06 | P3 | Unverified | **Install-script policy.** Root `package.json` has an `allowScripts` map listing six packages. Four packages in the lockfile that declare install scripts are not listed (`@scarf/scarf`, `msw`, `puppeteer`, `fsevents`). Whether the installed npm version enforces `allowScripts` was not tested; `npm ci` succeeds in CI either way. `puppeteer` is needed for report-card PDFs (RC-07). | root `package.json`; lockfile `hasInstallScript` |
| DEP-07 | P3 | Confirmed | **Version-range inconsistencies.** `@types/node` is `^20` in the web app and `^25` in the API (runtime is Node 22); `zod` is `^4.3.5` in the API and `^4.4.3` elsewhere (resolves to one version, 4.6.7). | manifests; lockfile |

PR #95 findings INF-12 (one low `minimatch` advisory in production dependencies), INF-13 and INF-14 are otherwise cited, not repeated.

### 4.3 Dependency usage check (supporting data)

Packages with a direct import found: `@sentry/node` (13 files), `@supabase/supabase-js` (1), `@getbrevo/brevo` (1), `bullmq`, `@bull-board/*`, `nodemailer`, `uuid`, `csv-parse`, `helmet`, `morgan`, `dotenv`. Counted by file-name search, not by type-aware analysis.

## 5. Secrets scan

### 5.1 Result

**No secret was found.** Result: *Confirmed for the patterns and scope below; absence of every possible secret is not provable.*

| Scope | Result |
|---|---|
| Tracked files in the current tree (excluding `package-lock.json`, `apps/api/src/generated`, binary files) | Pattern matches in 6 files, all placeholders or local defaults (below) |
| Tracked env-like or key files | Only `apps/api/.env.example`, `apps/api/.env.development.example`, `apps/web/.env.local.example`, `apps/web/.env.production.example`. All four contain empty or placeholder values. Real `.env*` files are in `.gitignore`. |
| Git history reachable from `refactor/modules` (646 commits, earliest 2026-02-06) | `git log -G` for the patterns below returned **no commits**. The only historical env-named file is `src/config/.env.ts`, a TypeScript source file (values not inspected beyond its first lines, which contained no assignments of secrets). No `.pem`, `.key`, `.p12`, credentials or service-account file was ever added. |

**Patterns searched:** Stripe-style `sk_/pk_ live/test` keys, AWS access key ids, PEM private-key headers, GitHub tokens, Slack tokens, Brevo `xkeysib-` keys, Google API keys, JWT-shaped strings, and `postgres://`, `redis://`, `mongodb://` URLs that contain a password, plus generic `secret|password|api key|token = "<12+ chars>"` assignments (after removing obvious test/example/placeholder lines).

### 5.2 Matches reviewed (values redacted)

| File:line | Kind | Assessment |
|---|---|---|
| `.github/workflows/ci.yml:30,31` | `postgresql://ci:…@localhost:5432/ci` | CI placeholder URL for `prisma generate`; no server is started |
| `apps/api/.env.development.example:9` | `postgresql://postgres:…@localhost:5432/school_portal` | Local development default |
| `apps/api/tests/setup/env.ts:35`, `tests/setup/safety.test.ts:10` | `postgresql://nobody:…@127.0.0.1:1/none` | Deliberately unreachable URL used when no test database is configured (a safety guard) |
| `docs/TESTING_GUIDE.md:49`, `docs/api-testing/README.md:46` | example URLs in documentation | Documentation placeholders |

### 5.3 Limits of this scan

- History of other branches (for example `checkpoint/dev-77174b8e6388`, `refactor/api`, `refactor/web`, `main`) was not scanned.
- Binary files, the lockfile and generated clients were excluded.
- Platform-side secrets (hosting provider, GitHub Actions secrets, Supabase, Paystack, Brevo, Termii) were not visible.
- GitHub secret scanning status was not visible.

### 5.4 Findings

| ID | Sev | Status | Finding | Evidence |
|---|---|---|---|---|
| SEC-01 | — | Confirmed (scope above) | No committed credentials in the current tree or reachable history. Recommend enabling GitHub secret scanning and push protection and rotating anything ever pasted into chat or docs outside the repository. | section 5.1 |
| SEC-02 | P3 | Confirmed | `docs/TESTING_GUIDE.md` and the examples use the password `password` for PostgreSQL. Acceptable for local use; recorded so it is not copied to a shared environment. | `docker-compose.yml`; `TESTING_GUIDE.md:49` |

## 6. Configuration and deployment files

| ID | Sev | Status | Finding | Evidence |
|---|---|---|---|---|
| CFG-01 | P3 | Confirmed | **Development compose publishes services on all interfaces with default credentials.** PostgreSQL 15 (`postgres`/`password`, port `5432:5432`) and Redis 7 (no password, `6379:6379`). Expected for local use, unsafe on a shared network or a server. Corroborates INF-09 (Redis configuration has no password or TLS option). | `docker-compose.yml` |
| CFG-02 | P3 | Confirmed | **`apps/api/.env.example` is almost empty** (190 bytes: a single commented `PLATFORM_BROADCAST_STRICT` line) while `apps/api/src/config/env.ts` validates about 37 variables. The complete list is in `.env.development.example`, whose header says to copy it to `.env.production` on the server. Corroborates INF-11. | `apps/api/.env.example`; `config/env.ts` |
| CFG-03 | P3 | Confirmed | **Three examples for two apps.** The web app has `.env.local.example` and `.env.production.example` (placeholders only). Documentation points to `docs/frontend/DEPLOYMENT.md` for the full list. | files |
| CFG-04 | — | Unverified | `deploy/Caddyfile.example` and `deploy/verify-host-forwarding.sh` were not reviewed line by line by the coordinator. PR #95 INF-07 notes that no deployment definition (Dockerfile, process manager, pipeline, rollback) exists. Assigned in the index as a remaining gap. | — |

## 7. Test gating and static test inventory (static counts, not run results)

> **Update 2026-12-10.** The counts below are static counts at baseline `fadad1b`, kept as history. The 27 describe-level skips and the failing suites listed in section 7.2 of the backlog no longer apply to the current CI: PR #100 runs them against PostgreSQL 16 (2,140 passed, 0 skipped). The four Events failures, the Staff Branches failure and the Student Import, Graduation and Finance fixture and application defects were fixed in PR #101. The varying totals came from `--test-force-exit` truncating test reports (removed). Not covered by CI: the 11 `scripts/db/verify-*.sh` checks.

| Measure | Value | Method |
|---|---|---|
| API test files (`*.test.ts` under `apps/api/tests`) | 153 | `find` |
| API test cases (lines starting with `it(` or `test(`) | 1,761 | `grep`; excludes generated or looped cases, so it is **not** the runner's count |
| Web test files / cases | 34 / 357 | `find` / `grep`; equals the 357 passing tests reported by PR #96 and in CI |
| API suites skipped without `TEST_DATABASE_URL` | 27 (describe-level `skip`) | `grep "dbTestsEnabled ? false : skipReason"` |
| API test files importing the database helper | 29 | `grep` (grades 4, graduation 3, finance 3, events 3, attendance 3, students 2, staff 2, infrastructure 2, foundation 2, user 1, subscriptions 1, report-cards 1, classes 1, branch-scope 1) |
| `.only` or focused tests | 0 | `grep` |
| Other conditional skips | `tests/infrastructure/request-context.test.ts:39` and `tests/audit/audit-redaction.test.ts:47` tolerate a missing `@sentry/node`; `tests/notifications/platform-targeting.test.ts:205` has a guarded dynamic import | read |
| Modules with no same-named test directory | `bank-reconciliation`, `expenses`, `fees`, `finance-reports`, `finance-settings`, `gateway-settlements`, `ledger`, `message-templates`, `payments`, `payroll`, `payroll-transfers`, `plans`, `platform-settings`, `school-settings` (tests exist elsewhere, mainly `tests/finance` and `tests/settings`) | `ls` |

**Important distinction.** Why a database suite is skipped is documented: the helper skips with "TEST_DATABASE_URL is not set" (`tests/helpers/test-database.ts:22`). Whether those 27 suites **pass** against a real database is not shown by CI or by any submitted audit report. The only recorded database-enabled results in the repository are in `docs/POST_STABILIZATION_BACKLOG.md`:

- **Section 7.2** lists **seven** database-backed suites that failed in a local PostgreSQL 16.15 run (`events/event-types.db` 4 fail; `graduation/graduation.db` 18 cancelled; `students/student-import.db` 7 cancelled; `finance/invoice-payments.db` 5 cancelled, check constraint `FeeInvoice_total_adds_up`; `staff/staff-branches.db` 1 fail, "No tenant context found"; `subscriptions/school-invoice-history.db` 5 cancelled; `user/list-platform-users.db` 6 cancelled, Prisma error). Causes were "not diagnosed". This is a **recorded claim from the repository, not reproduced by this audit**.
- **Section 7.3** records that the reported API total varied between runs (1,918, 1,905, 1,883, all with 0 failures) because output is lost under `--test-force-exit`, and that running each of the 153 files separately gave a stable 1,886 tests. This is relevant to any reconciliation of differing test totals.

Anything the audit reports about database-enabled runs must come from the backend audit (`01-backend-audit.md`) with the exact command, database and migration state stated. The coordinator has not run any.

**Per-module static test coverage** (test files that import the module) is tabulated in the master index, section 4. It is an import count, not a measure of business-workflow coverage; finance workflow coverage is Dev 2's scope.

## 8. Recommended next actions (proposals, nothing started)

1. Turn on branch protection for `refactor/modules` and `main` with required checks (`api`, and `web` once `continue-on-error` is removed). (CI-01, CI-04) **Status 2026-12-10: still outstanding** (the setting is manual; verified `protected: false` today).
2. Add a PostgreSQL service and `TEST_DATABASE_URL` to the `api` job so the 27 suites run, and print the skip count prominently. Do this only after the backend audit establishes the current database-enabled results, so the job does not go red unexpectedly. (CI-02) **Status 2026-12-10: done by PR #100.**
3. Add an API build step (after INF-01 is fixed), a contracts typecheck and the endpoint-audit script. (CI-03)
4. Enable Dependabot alerts and GitHub secret scanning; set `target-branch` for Dependabot. (DEP-01, SEC-01)
5. Add a `permissions:` block and pin actions by SHA. (CI-05)
6. Fix `checkbox.tsx` to use the local helper and drop the `cn` package. (DEP-02)
7. Remove unused dependencies after confirming each. (DEP-04, DEP-05)
8. Fill in `apps/api/.env.example` or delete it in favour of one canonical example. (CFG-02)

## 9. Reproduction

All commands are read-only. `$R` is `repos/younghustler252/multi-school-portal`.

```bash
gh api $R/branches/refactor/modules --jq .protected
gh api "$R/actions/runs?per_page=8&branch=refactor/modules" --jq '.workflow_runs[] | "\(.created_at) \(.conclusion) \(.head_sha[0:7])"'
gh api $R/commits/refactor/modules/check-runs --jq '.check_runs[] | "\(.name) \(.conclusion)"'
gh api "$R/dependabot/alerts?state=open"          # 403 when disabled
grep -rn 'dbTestsEnabled ? false : skipReason' apps/api/tests | wc -l
git log -E --format='%h %cs' -G'<secret patterns>' -- . ':!package-lock.json' ':!apps/api/src/generated'
```
