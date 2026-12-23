# Dependency audit remediation (Issue #170)

Base: `feature/report-cards` @ `a05fcd9`. Command of record (CI Audit job): `npm audit --omit=dev --audit-level=high`.

## Baseline (before): 12 findings, 3 high / 8 moderate / 1 low; CI command exit 1
| Advisory | Package (installed) | Path | Patched | Reachability |
|---|---|---|---|---|
| GHSA-6746-99mh-37fc (high) | axios 1.20.0 | api and web direct | >=1.21.0 | production: HTTP client in api and web |
| GHSA-f763-mv98-7rv9 (high) | mysql2 3.24.4 | prisma@7.10.1 (pinned dependency) -> mysql2; flagged `prisma` | >=3.25.0 | Prisma CLI dev-server path (`prisma dev`, MySQL); the app uses PostgreSQL, not loaded at runtime |
| GHSA-r9w7-75q6-r884 (moderate) | cron-parser 4.9.0 | bullmq@5.79.2 -> cron-parser; flagged bullmq, @bull-board/api, /express, /ui | cron-parser >=5.11; only via bullmq 6 | loaded at runtime, but every schedule is a constant (`pattern`/`every` literals in `infrastructure/jobs/queues`); no user-supplied cron string reaches the parser |
| GHSA-rfgr-cjwv-66j6 (moderate) | semver 7.8.5 | bullmq (pinned exact 7.8.5), jsonwebtoken, next/sharp | >=7.8.6 | runtime; ranges parsed are internal |
| GHSA-c5cf-gf4q-92vj (moderate) | mongodb 7.8.0 | mongoose@9.12.3 -> mongodb ~7.8; flagged mongoose | mongodb >=7.9 (mongoose >=9.13) | runtime only if OIDC auth is used; not configured |
| GHSA-3924-r96c-gp9w (low) | minimatch 11.0.9 | swagger-jsdoc -> glob (override) -> minimatch | >=11.0.10 | build/docs tooling |

## Changes (no force, no major upgrade)
- `apps/api/package.json`: `axios ^1.18.1 -> ^1.21.0`, `mongoose ^9.12.3 -> ^9.13.0`.
- `apps/web/package.json`: `axios ^1.18.1 -> ^1.21.0`.
- Root `package.json` overrides: `glob.minimatch ">=11.0.1" -> ">=11.0.10"`; new `mysql2: "3.25.0"` (prisma pins 3.24.4 exactly); new `bullmq.semver: "^7.8.6"` (bullmq pins 7.8.5 exactly).
- `package-lock.json` regenerated with npm 11 (`install --package-lock-only`, then `update mysql2 semver minimatch`); the plain npm 10 resolver left mongoose at 9.12.3. Lock diff: axios 1.20.0->1.23.0, mongoose 9.12.3->9.13.6, mongodb 7.8.0->7.9.1 (now hoisted), mysql2 3.24.4->3.25.0, semver 7.8.5->7.8.6 (dev semver 6.3.1->6.3.2), minimatch 11.0.9->11.0.22 (brace-expansion 5.0.12->5.1.6), plus resulting transitive patch/minor moves: sql-escaper 1.5.2->1.10.5 (replaces named-placeholders), mongodb-connection-string-url 7.0.2->7.0.3, whatwg-url 14.2.0->15.1.0, tr46 5.1.1->6.0.0, webidl-conversions 7.0.0->8.0.1, bson 7.3.4->7.4.0, saslprep 1.6.3->1.6.7, @isaacs/nonrecursive-glob-match 1.1.0->1.1.10. `glob` stays 14.0.6 (a broad `update glob` would have moved it to 15; discarded).

## After: 5 findings, 0 high / 5 moderate / 0 low; CI command exit 0
Closed: axios, mysql2/prisma (high), semver, mongodb/mongoose, minimatch.
Remaining (moderate, one root advisory GHSA-r9w7-75q6-r884): cron-parser -> bullmq 5.79.2 -> @bull-board/api, /express, /ui.
Not applied: bullmq 6.9.x (the audit's only fix). It is a major upgrade that also moves cron-parser to v5 (`parseExpression` -> `CronExpressionParser`), and the S1/S2 queue and worker behaviour is tested against 5.79.2. Overriding cron-parser to 5.x under bullmq 5 would break its internal calls. Recommended follow-up: a dedicated BullMQ 6 migration issue (queues, schedulers, S1/S2 Redis tests, bull-board 8.6).
