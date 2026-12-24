# Dependency audit remediation (Issue #170)

Base: `feature/report-cards` @ `a05fcd9`. Command of record: `npm audit --omit=dev --audit-level=high`.

## Baseline (before): 12 vulnerable package instances in six distinct advisory chains; CI command exit 1

Counting: `npm audit` counts vulnerable *package instances*, not advisories. The baseline (local run, reproduced from the failed CI Audit job) reported **12 instances = 3 high, 8 moderate, 1 low**. They derive from the **six advisory chains** in the table (axios; mysql2 -> prisma; cron-parser -> bullmq -> @bull-board/api, /express, /ui; semver -> bullmq; mongodb -> mongoose; minimatch). Instances per chain: axios 1; mysql2 + prisma 2; cron-parser + bullmq + three bull-board packages 5; semver 1; mongodb + mongoose 2; minimatch 1; (the semver advisory also flagged bullmq, already counted in its chain).

| Advisory | Package (installed) | Path | Patched | Reachability |
|---|---|---|---|---|
| GHSA-6746-99mh-37fc (high) | axios 1.20.0 | api and web direct | >=1.21.0 | production: HTTP client in api and web |
| GHSA-f763-mv98-7rv9 (high) | mysql2 3.24.4 | prisma@7.10.1 (pinned dependency) -> mysql2; flagged `prisma` | >=3.25.0 | Prisma CLI dev-server path (MySQL); the app uses PostgreSQL, not loaded at runtime |
| GHSA-r9w7-75q6-r884 (moderate) | cron-parser 4.9.0 | bullmq@5.79.2 -> cron-parser; flagged bullmq, @bull-board/api, /express, /ui | cron-parser >=5.11; only via bullmq 6 | loaded at runtime, but schedules are constants in `infrastructure/jobs/queues`; no user-supplied cron string reaches the parser |
| GHSA-rfgr-cjwv-66j6 (moderate) | semver 7.8.5 | bullmq (pinned exact 7.8.5), jsonwebtoken, next/sharp | >=7.8.6 | runtime; ranges parsed are internal |
| GHSA-c5cf-gf4q-92vj (moderate) | mongodb 7.8.0 | mongoose@9.12.3 -> mongodb ~7.8; flagged mongoose | mongodb >=7.9 (mongoose >=9.13) | unused dormant dependency path; removed in this remediation |
| GHSA-3924-r96c-gp9w (low) | minimatch 11.0.9 | swagger-jsdoc -> glob (override) -> minimatch | >=11.0.10 | build/docs tooling |

## Changes (no force; unused MongoDB integration removed)

- `apps/api/package.json`: upgraded axios to `^1.21.0`; removed unused `mongoose` dependency.
- `apps/web/package.json`: upgraded axios to `^1.21.0`.
- Root overrides: `glob.minimatch` to `>=11.0.10`; `mysql2: 3.25.0`; `bullmq.semver: ^7.8.6`.
- `package-lock.json`: regenerated dependency graph was pruned for the removed MongoDB/Mongoose path. Removed the Mongoose/MongoDB driver chain and its exclusive URL/type dependencies, including `mongoose`, `mongodb`, `mongodb-connection-string-url`, `bson`, `@mongodb-js/saslprep`, `whatwg-url`, `tr46`, and `webidl-conversions`. The lockfile retains URL packages still required by development tooling in their own nested dependency paths.
- Removed `apps/api/src/infrastructure/database/mongodb/connection.ts`. The module only exported an unused Mongoose connection function and was not imported or called by API source or tests.
- Removed `apps/api/tests/dependencies/mongo-compat.test.ts`; it existed solely to smoke-test the now-removed database integration.
- PostgreSQL + Prisma remain the only supported SchoolOS database path. No schema, migrations, tenant database architecture, or PostgreSQL code was changed.

### Dependency movement and compatibility notes

The earlier draft upgraded Mongoose to 9.13.x and MongoDB to 7.9.x, which pulled production-root major transitive updates to `whatwg-url` 15, `tr46` 6, and `webidl-conversions` 8. Those upgrades are no longer needed: the MongoDB dependency graph and those root lock entries have now been removed. The separate nested copies required by jsdom/data-urls development tooling remain. No BullMQ, Prisma, or Next major upgrade was made.

## MongoDB/Mongoose removal evidence

The dormant module read `DB_URI` and called `mongoose.connect`, but it was not wired into API startup, dependency injection, worker startup, scripts, or tests. The API runtime uses PostgreSQL through Prisma. This task removes the unused connection module and the direct Mongoose dependency rather than maintaining an inactive database integration solely to address an audit finding.

The removal is intentionally limited to the unused Mongoose/MongoDB path. No MongoDB server, authentication/OIDC, replica-set, or data-operation support is claimed or retained. Any future request to reintroduce MongoDB must be treated as a separately scoped architecture decision and reviewed implementation.

## Evidence for the last code-changing head (62f8694a1236de9c0081165f93806aa7635412ff)

Local runs and GitHub Actions results are kept separate.

**CI (GitHub Actions, PR #176, pull_request run #598 on SHA `62f8694a1236de9c0081165f93806aa7635412ff`):** jobs `api`, `web` and `audit` all concluded `success`. The audit job runs `npm ci` then `npm audit --omit=dev --audit-level=high`; its log reports **5 moderate severity vulnerabilities** (instances), all from the single `cron-parser` advisory GHSA-r9w7-75q6-r884 (`cron-parser` -> `bullmq` -> `@bull-board/api`, `/express`, `/ui`), **0 high**, and the command exits successfully. This is not "zero vulnerabilities" and not a clean full dependency tree (see next section). Earlier run #595 (head `22d6422`, before the MongoDB removal) was also green and is not evidence for this head. Runs #596 and #597 were superseded (cancelled) by newer pushes.

**Local (not CI):** at the head before removal the local production audit reported 0 high / 5 moderate with the MongoDB advisory among them; the CI result above for the current head is the authoritative post-removal count.

**Previously verified documentation-only head:** `b8f206514dd674319bf82e21a41170c129cfc47e`. That commit changed this evidence document only; it did not change manifests, the lockfile, or application code. GitHub Actions pull-request run **#601** on that exact SHA completed with `api`, `web`, and `audit` all successful. The API job passed Prisma generation, disposable-database migrations, typecheck, connection-budget validation, and PostgreSQL-backed tests; the Web job passed tests, typecheck, lint, and build; the Audit job passed `npm audit --omit=dev --audit-level=high`. The detailed run #598 evidence above remains the CI evidence for the last code-changing head (`62f8694...`). The audit threshold does not imply zero vulnerabilities.

**Documentation correction history:** follow-up documentation-only commits after `b8f2065` clarify that `62f8694` is the last code-changing head and that run #601 verifies the earlier documentation-only head. For approval, use the current PR head and its own GitHub Actions result; do not treat an earlier SHA's CI as verification of a later commit.

## Full-tree audit (`npm audit`, dev dependencies included)

`npm ci` prints **14 vulnerabilities (13 moderate, 1 critical)** for the whole installed tree; the Audit job gates only on production dependencies (`--omit=dev --audit-level=high`). Reproduced locally at this head with `npm audit --json` (5 + 1 + 8 = 14 instances; 13 moderate, 1 critical):

| Instances | Advisory | Path | Scope |
|---|---|---|---|
| 5 moderate | GHSA-r9w7-75q6-r884 | cron-parser -> bullmq -> @bull-board/* | production; the deferred BullMQ 6 item |
| **1 critical** | **GHSA-p4f5-76q4-ffq7** (Vite: network-exposed development server permits remote code execution; affects vite >=8.3.0 <8.3.7) | `apps/web` devDependency `vitest@4.1.12` -> `vite@8.3.6` (nested, `node_modules/vitest/node_modules/vite`) | **dev/test tooling only**; absent from `npm audit --omit=dev` |
| 8 moderate | GHSA-g3hv-75wg-m249, GHSA-c859-jr93-m5j4 (minimatch, 1 instance) and its consumers: `@typescript-eslint/{eslint-plugin,parser,type-utils,typescript-estree,utils}`, `typescript-eslint`, `nodemon` (7 instances) | eslint/nodemon tooling via nested minimatch 10.2.x | dev tooling only |

Classification of the critical finding: the vulnerable component is the Vite **development server**; it is reached only through Vitest in `apps/web` (`vitest run` for tests, not a deployed server) and is never installed in a production install (`--omit=dev`). It is outside Issue #170's production scope and no production path is affected. It is **not fixed in this PR**. A narrow follow-up is recommended (separate issue): refresh `vite` to >=8.3.7 within Vitest's compatible range (a patch-level lock update, available as 8.3.7/8.3.8), together with the dev-tooling minimatch/typescript-eslint/nodemon moderates, and consider running Vitest watch/UI mode only on trusted local machines until then. This follow-up has not been filed yet.

## MongoDB removal trace at this head (reproducible)

Command (tracked files only, so Git history, `node_modules` and untracked files are excluded; lockfile and generated Prisma runtime listed separately):

```
git ls-files -z -- . ':(exclude)package-lock.json' ':(exclude)apps/api/src/generated' \
  | xargs -0 grep -nIiE "mongoose|mongodb|DB_URI|MONGO_URI"
```

Result: the only hits are in this document (`docs/backend/DEPENDENCY_AUDIT_REMEDIATION_170.md`, historical/explanatory). No match in `apps/api/src`, `apps/api/tests`, `apps/web`, `packages`, scripts, `package.json` files, env examples, Docker or `.github` workflow files.
Excluded and checked separately:
- `package-lock.json`: `grep -ci mongo package-lock.json` = **0**.
- `apps/api/src/generated/{public,tenant}/runtime/*` (tracked, generated Prisma client runtime): the string "mongodb" appears only as one value in Prisma's generic multi-database `ConnectorType` union and a doc comment for `$runCommandRaw`, plus minified runtime. This is Prisma's own provider list, not a MongoDB integration; PostgreSQL remains the datasource.
Not claimed: a zero-reference result for Git history or for packages inside `node_modules`.

## GitGuardian alert triage (incident 44108150)

GitGuardian reported a Generic Password in `apps/api/tests/dependencies/mongo-compat.test.ts` at commit `964b059`, line 31 (the percent-encoded credentials in a local test connection string such as `mongodb://user:p%40ss%2Fword@db1:27017,db2:27018/app?...` used to exercise URL parsing). Assessment: **false positive**. The value is an obviously synthetic placeholder password for a non-existent host used as a parsing fixture in an offline test; it was never a credential for any service, system or environment, and no real secret was involved. The file was deleted from the tree by commit `ec5f8c0` and is not present at the current head; the commit remains in the PR's history. Actions: no credential rotation (nothing to rotate); no history rewrite (shared branch, not authorized); the incident should be marked **false positive / test fixture** in the GitGuardian dashboard by someone with access (the bot comment links incident 44108150); this session cannot change dashboard state.

## Deferred

Do not apply `npm audit fix --force`. The remaining production advisory chain is moderate `cron-parser` through BullMQ 5.79.2 and Bull Board. Its fix requires BullMQ 6 (a major migration that changes cron-parser APIs and queue/worker compatibility) and stays deferred to a separately authorized task.
