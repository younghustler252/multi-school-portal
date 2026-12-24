# Dependency audit remediation (Issue #170)

Base: `feature/report-cards` @ `a05fcd9`. Command of record: `npm audit --omit=dev --audit-level=high`.

## Baseline (before): 12 findings, 3 high / 8 moderate / 1 low; CI command exit 1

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

## Audit status after removal

The preceding PR head `22d6422f87d3d52eee591145c9d99442f3475a91` passed CI run #595 (API, Web, Audit). That run predates this removal and is not evidence for the current head.

Before MongoDB removal, the local audit reported 5 findings (0 high / 5 moderate / 0 low): the MongoDB advisory plus the remaining cron-parser advisory chain. Removing the MongoDB package graph should eliminate the MongoDB advisory; the expected remaining findings are the cron-parser/BullMQ 5 moderate instances. This expected count is not represented as verified. A fresh CI Audit job and full API/Web checks must confirm the current branch state.

Do not apply `npm audit fix --force`. The only remaining known production advisory chain is moderate `cron-parser` through BullMQ 5.79.2 and Bull Board. The audit's fix requires BullMQ 6, a major migration that changes cron-parser APIs and queue/worker compatibility; it remains deferred to a separately authorized task.
