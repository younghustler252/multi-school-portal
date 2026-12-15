# 05 — Documentation Verification

| | |
|---|---|
| Owner | Audit coordinator (master audit workstream) |
| Repository | `younghustler252/multi-school-portal` |
| Baseline | `refactor/modules` at `fadad1b` |
| Audit date | 2026-12-08 |
| Mode | Read-only. Only files under `docs/audit/` were added. |

## 1. Scope and limits

**Done (source-reviewed, programmatic where stated):**

- Inventory comparison: `apps/api/src/modules` (35 directories) against `docs/backend/modules/*.md` (35 files) and the documentation index.
- Link check over all 108 Markdown files: relative links, and backtick-quoted repository paths.
- Claims checked against code: `docs/README.md`, `docs/DOCUMENTATION_MIGRATION_MAP.md`, `CONTRIBUTING.md`, `docs/TESTING_GUIDE.md`, `README.md`.
- Test-gating statements checked against the tests.

**Not done:**

- **Nothing here is runtime-verified.** No documented command was executed (no dependencies are installed in this environment).
- The ~35 module guides were **not** each re-verified against their module's source. That is part of the per-module backend audit (`01-backend-audit.md`, pending) and the frontend/contract reviews (PR #95, #96). This report checks inventory, links, claims in the top-level documents and consistency; it does not certify any module guide.
- `docs/swagger.yaml`, route inventory and OpenAPI plan accuracy are covered by PR #95 (API-03) and not repeated.

**Terms.** *Source-reviewed* = compared with source code by reading. *Runtime-verified* = executed against a running system. No document in the repository is runtime-verified by this audit.

## 2. Summary

- The documentation is extensive (108 Markdown files, a documentation map, per-module guides, a remediation register) and **honest about its own limits**: most guides say "source-reviewed; runtime verification outstanding".
- **Inventory is nearly complete:** 33 of 35 modules have a same-named guide. The two exceptions are naming/placement issues (`events`, `user`), not missing content.
- **Link health is good:** 2 broken relative links in 108 files. 
- **Real inaccuracies exist in entry-point documents:** the index table is corrupted by literal `\n` text in four rows, it links a file that does not exist, `CONTRIBUTING.md` describes an excluded module that no longer exists, and `DOCUMENTATION_MIGRATION_MAP.md` states a module count (34) that disagrees with the repository (35).
- **Missing documents** that the brief expects to exist: an audit/verification record per module, a documented current OpenAPI contract (PR #95 API-03), an operations runbook (backup, restore, deploy, rollback; PR #95 INF-04, INF-07), and a single environment-variable reference.

## 3. Inventory reconciliation

### 3.1 Module count (35 vs 36)

- **Backend modules in the repository: 35** (`ls apps/api/src/modules | wc -l` = 35), listed in the master index.
- **Module guides in `docs/backend/modules/`: 35 files.** They map as follows:

| Situation | Items |
|---|---|
| Module with same-named guide | 33 |
| Module whose guide has a different name | `user` → `users.md` |
| Module with **no guide** | `events` (nearest documents: `docs/backend/EVENTS_CALENDAR_PROPOSAL.md`, `docs/frontend/EVENT_TYPES_API.md`) |
| Guide with **no module of that name** | `graduation-lifecycle.md` (graduation is implemented inside `students` and `enrolment`; tests live in `tests/graduation`) |

- `docs/DOCUMENTATION_MIGRATION_MAP.md` line 3 says "34 API module folders documented". Neither 34 nor 36 matches the repository (35 modules, 35 guides). **Any "36 modules" figure comes from counting guide files plus an extra item, or from another branch; it is not supported by this baseline.** Whoever produced a 36 figure should state what they counted. (A 36th backend source folder does not exist under `apps/api/src/modules`; other top-level areas such as `foundation`, `infrastructure` or `shared` are not modules.)

### 3.2 Documentation index coverage (`docs/README.md`)

- The index lists the module guides but has **no row for `events`** (see above), and shows the guide as "Users Module" for module `user`.
- Three literal backslash-n sequences (`\n`) appear on line 27 of `docs/README.md` where newlines belong, so four table rows (API Error Handling, API Contract Documentation, Mounted API Route Inventory, OpenAPI Migration Plan) are joined into one line.

## 4. Findings register

| ID | Sev | Status | Document | Finding | Evidence |
|---|---|---|---|---|---|
| DOC-01 | P2 | Confirmed | `docs/README.md` | **Entry-point index is corrupted and incomplete.** Three literal `\n` sequences join four table rows (line 27). Links `REPORT_CARDS_MODULE_NOTES.md`, which does not exist (the file is `docs/REPORT_CARDS_NOTES.md`). No row for the `events` module. The index is the stated reading path in `README.md`, so a new developer meets it first. | `docs/README.md:27`; broken-link check |
| DOC-02 | P2 | Confirmed | `CONTRIBUTING.md` line 41 | **Stale instruction.** It says an unfinished unmounted module `super-admin` is excluded in `apps/api/tsconfig.json` and tells the reader to delete that line when finished. The `exclude` list is empty and no `super-admin` module exists under `apps/api/src/modules`. | `CONTRIBUTING.md:41`; `apps/api/tsconfig.json`; `ls apps/api/src/modules` |
| DOC-03 | P3 | Confirmed | `docs/DOCUMENTATION_MIGRATION_MAP.md` | **Count and status are out of date.** "34 API module folders documented" (actual 35). The document is a **plan** (its own wording): about 15 backtick paths in it (`docs/backend/testing.md`, `docs/security/auth-audit.md`, `docs/operations/go-live.md`, `docs/workstreams/...`, `docs/api/openapi.yaml`, and others) are target locations that do not exist. This is not an error, but nothing in the file marks migration progress per file, so readers cannot tell what has moved. | file header and section 2 |
| DOC-04 | P3 | Confirmed | `docs/*_MODULE_NOTES.md` | **Historical notes cite documents that are absent:** `docs/ACADEMIC_STRUCTURE_AUDIT.md` (Sessions, Classes, Enrolment notes), `docs/STUDENTS_MODULE_AUDIT.md`, `docs/GUARDIANS_MODULE_AUDIT.md`. `docs/AUTH_AUDIT.md:146` cites `docs/AUTH_MODULE_NOTES.md` (also absent, and says so). Those notes also record TypeScript error counts and test results from earlier states ("73 before, 64 after") that are not true of the baseline and are not marked as historical in the file titles. | `docs/CLASSES_MODULE_NOTES.md:3`, `SESSIONS_MODULE_NOTES.md:3`, `STUDENTS_MODULE_NOTES.md:3`, `GUARDIANS_MODULE_NOTES.md:3`, `ENROLMENT_MODULE_NOTES.md:3` |
| DOC-05 | P3 | Confirmed | `docs/api/*`, `docs/api/README.md`, `OPENAPI_MIGRATION_PLAN.md` | Refer to `docs/api/openapi.yaml`, which does not exist. The plan is partly out of date (REM-112 to REM-115 are done, per PR #95 API-03). | link/path check |
| DOC-06 | P2 | Confirmed (document content); test results Unverified | `docs/POST_STABILIZATION_BACKLOG.md` §7.2–7.3 | **Known failing database tests are recorded only in a backlog file.** Seven database-backed suites are listed as failing in a local PostgreSQL 16.15 run with causes undiagnosed, and the reported API total is said to vary between runs (1,918 / 1,905 / 1,883; stable 1,886 per file). Neither `docs/TESTING_GUIDE.md` nor `docs/README.md` mentions these failures, and CI cannot show them. The claims were not reproduced by this audit. Also, only one decision record (0002) exists in `docs/decisions`; there is no 0001. | `POST_STABILIZATION_BACKLOG.md:88-98`; `ls docs/decisions` |
| DOC-07 | P3 | Confirmed | `README.md` | Mentions `apps/web/.env.local` (expected to be user-created and git-ignored, so not an error). Otherwise its commands match the root scripts (`build:api`, `build:web`, `typecheck:all`, `test`, `check`, `db:up`, `dev:*`). | `README.md`; root `package.json` |
| DOC-08 | P2 | Confirmed | `docs/TESTING_GUIDE.md` | **Accurate and useful**, with one gap: it correctly says database tests are skipped without `TEST_DATABASE_URL` (line 31, 39) and that a passing run can include skips, but gives no way to count them, and CI (which sets no database) is not mentioned as skipping them. See CI-02 in `04`. The reference to `apps/api/.env.test` is correct (the file is user-created and ignored by git). | `TESTING_GUIDE.md`; `ci.yml` |
| DOC-09 | P3 | Confirmed | `docs/GO_LIVE_CHECKLIST.md` and `docs/POST_STABILIZATION_BACKLOG.md` | Not verified item by item against deployment (there is no deployment definition in the repository, INF-07). The index already says "verify each item". | index; INF-07 |
| DOC-10 | P3 | Confirmed | `docs/schoolos-api-documentation.md`, `docs/swagger.yaml` | Obsolete or starter content (PR #95 API-03). Their presence beside the real route inventory can mislead. Not repeated here. | PR #95 |
| DOC-11 | P3 | Confirmed | `apps/web/README.md` | One line. Matches frontend finding F14. | PR #96 |

### Claims in top-level documents that were checked and held

| Claim | Where | Result |
|---|---|---|
| Source on `refactor/modules` is authoritative when documents disagree | `docs/README.md` | Consistent with how documents describe themselves |
| CI regenerates Prisma clients and fails if committed copy differs; `build -w apps/api` regenerates first | `CONTRIBUTING.md:48` | **Matches** `ci.yml` and the `prebuild` script. Note that the second half is the same mechanism that causes INF-01 (generated output is not emitted to `dist`) |
| `npm run check` runs API typecheck and tests, not the web build; there is no root `npm run build` | `TESTING_GUIDE.md:19` | **Matches** root `package.json` |
| Database tests use `tests/helpers/test-database.ts`, require a database name containing `test`, create a random schema, apply sorted tenant migrations, drop afterwards | `TESTING_GUIDE.md:57` | Consistent with the helper's structure (read-level only, not executed) |
| Unreachable database URL is used when none is configured | `TESTING_GUIDE.md:67` | **Matches** `tests/setup/env.ts:35` |
| Web checks are report-only while the web app is brought up to date | `CONTRIBUTING.md:8` | Matches `continue-on-error`; stale in spirit because the web job now passes (CI-04) |

## 5. Documentation gaps (documents that should exist)

| ID | Missing or needed document | Why | Related |
|---|---|---|---|
| DG-01 | Operations runbook: deploy, rollback, backup, restore, migration rollout and failure handling | No deployment definition and no scheduled backup in the repository | INF-04, INF-07, DB-01 |
| DG-02 | Single environment-variable reference (API and web) with required/optional, secret/non-secret, and the production example | `.env.example` is nearly empty; `.env.development.example` doubles as the production template | CFG-02 |
| DG-03 | Current API contract (OpenAPI or equivalent) generated from code | Only a route inventory exists; `swagger.yaml` is obsolete | API-03 |
| DG-04 | Events module guide (`docs/backend/modules/events.md`) | Module exists, only a proposal and a web API note exist | section 3.1 |
| DG-05 | Per-module verification record (what was runtime-verified, when, with which command) | Every guide says runtime verification is outstanding; there is nowhere to record it as it happens | backend audit |
| DG-06 | Frontend documentation: `apps/web/README.md` is one line; `docs/frontend/*` records are mixed historical and current | | DOC-11, PR #96 |
| DG-07 | Security documentation: threat model, rate-limit and lockout policy, session lifecycle, incident contact | Auth behaviour is documented in `docs/AUTH_AUDIT.md` and the architecture guide but there is no policy document | PR #95 AUTH-01…AUTH-12 |
| DG-08 | Report Cards product requirements (target behaviour) | The proposal is not in the repository or the project context; only implementation notes exist | RC-00 |
| DG-09 | Decision records beyond 0002 (identity/membership, schema-per-tenant, money as integer minor units, shared-contracts policy) | Decisions are recorded inside long architecture notes instead | |

## 6. Recommended next actions (proposals, nothing started)

1. Repair `docs/README.md` (remove literal `\n`, fix the Report Cards link, add `events`) — DOC-01.
2. Replace the `super-admin` paragraph in `CONTRIBUTING.md` — DOC-02.
3. Add status markers to `DOCUMENTATION_MIGRATION_MAP.md` (done / not started per target file) and correct the module count — DOC-03.
4. Mark the `*_MODULE_NOTES.md` files and `docs/frontend/baseline/*` as historical in their titles, and remove references to missing documents — DOC-04.
5. Write the four most valuable missing documents first: operations runbook, environment reference, events guide, current API contract — DG-01 to DG-04.
6. Decide where module verification records live and require a command, environment and date for every "verified" claim — DG-05.

## 7. Reproduction

```bash
ls apps/api/src/modules | wc -l                       # 35
ls docs/backend/modules | wc -l                       # 35
python3 -I - <<'EOF'                                   # link check (read-only)
import os,re,glob
for f in glob.glob('**/*.md',recursive=True):
    t=open(f,encoding='utf8',errors='ignore').read()
    for m in re.finditer(r'\]\(([^)#\s]+)(#[^)]*)?\)',t):
        u=m.group(1)
        if re.match(r'(https?:|mailto:|/)',u): continue
        if not os.path.exists(os.path.normpath(os.path.join(os.path.dirname(f),u))): print(f,u)
EOF
grep -n '\\n' docs/README.md
grep -n 'super-admin' CONTRIBUTING.md apps/api/tsconfig.json
```
