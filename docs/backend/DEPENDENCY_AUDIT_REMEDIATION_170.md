# Dependency audit remediation (Issue #170)

Base: `feature/report-cards` @ `a05fcd9`. Command of record (CI Audit job): `npm audit --omit=dev --audit-level=high`.

## Baseline (before): 12 findings, 3 high / 8 moderate / 1 low; CI command exit 1
| Advisory | Package (installed) | Path | Patched | Reachability |
|---|---|---|---|---|
| GHSA-6746-99mh-37fc (high) | axios 1.20.0 | api and web direct | >=1.21.0 | production: HTTP client in api and web |
| GHSA-f763-mv98-7rv9 (high) | mysql2 3.24.4 | prisma@7.10.1 (pinned dependency) -> mysql2; flagged `prisma` | >=3.25.0 | Prisma CLI dev-server path (`prisma dev`, MySQL); the app uses PostgreSQL, not loaded at runtime |
| GHSA-r9w7-75q6-r884 (moderate) | cron-parser 4.9.0 | bullmq@5.79.2 -> cron-parser; flagged bullmq, @bull-board/api, /express, /ui | cron-parser >=5.11; only via bullmq 6 | loaded at runtime, but every schedule is a constant (`pattern`/`every` literals in `infrastructure/jobs/queues`); no user-supplied cron string reaches the parser |
| GHSA-rfgr-cjwv-66j6 (moderate) | semver 7.8.5 | bullmq (pinned exact 7.8.5), jsonwebtoken, next/sharp | >=7.8.6 | runtime; ranges parsed are internal |
| GHSA-c5cf-gf4q-92vj (moderate) | mongodb 7.8.0 | mongoose@9.12.3 -> mongodb ~7.8; flagged mongoose | mongodb >=7.9 (mongoose >=9.13) | declared but not imported on any executed API path (see Mongo exposure below); OIDC auth not configured |
| GHSA-3924-r96c-gp9w (low) | minimatch 11.0.9 | swagger-jsdoc -> glob (override) -> minimatch | >=11.0.10 | build/docs tooling |

## Changes (no force; major transitive updates documented below)
- `apps/api/package.json`: `axios ^1.18.1 -> ^1.21.0`, `mongoose ^9.12.3 -> ^9.13.0`.
- `apps/web/package.json`: `axios ^1.18.1 -> ^1.21.0`.
- Root `package.json` overrides: `glob.minimatch ">=11.0.1" -> ">=11.0.10"`; new `mysql2: "3.25.0"` (prisma pins 3.24.4 exactly); new `bullmq.semver: "^7.8.6"` (bullmq pins 7.8.5 exactly).
- `package-lock.json` regenerated with npm 11 (`install --package-lock-only`, then `update mysql2 semver minimatch`); the plain npm 10 resolver left mongoose at 9.12.3. `glob` stays 14.0.6 (a broad `update glob` would have moved it to 15; discarded).

### Lockfile movements, classified
Direct/targeted (in-range or pinned-range moves): axios 1.20.0->1.23.0 (minor), mongoose 9.12.3->9.13.6 (minor), mongodb 7.8.0->7.9.1 (minor, hoisted to the root), mysql2 3.24.4->3.25.0 (minor), semver 7.8.5->7.8.6 (patch), minimatch 11.0.9->11.0.22 (patch), brace-expansion 5.0.12->5.1.6 (minor).

**Major-version transitive changes (production runtime, all pulled in by `mongodb@7.9.1`):**
| Package | Change | Why it is required |
|---|---|---|
| `whatwg-url` | 14.2.0 -> **15.1.0** (major) | `mongodb-connection-string-url@7.0.3` (required by `mongodb@7.9.1`, which mongoose 9.13 requires to close GHSA-c5cf-gf4q-92vj) declares `whatwg-url ^15.0.1`; 7.0.2 declared `^14.1.0`. Only this package uses the root copy; jsdom (dev) has its own nested 17.x. |
| `tr46` | 5.1.1 -> **6.0.0** (major) | dependency of whatwg-url 15 |
| `webidl-conversions` | 7.0.0 -> **8.0.1** (major) | dependency of whatwg-url 15; also dedupes two nested 8.0.1 copies under jsdom/data-urls |

Compatibility risk: these parse MongoDB connection-string URLs (host/IDNA/percent-encoding behaviour) and are used only by the Mongo driver. Both whatwg-url majors require Node >=20 (repo is Node 22). The driver's own maintainers ship 7.9.1 against whatwg-url 15, so the combination is the supported one; the risk is behavioural differences in URL parsing for unusual connection strings, not an API break. It cannot be avoided without staying on the vulnerable mongodb 7.8.x (an `overrides` pin of whatwg-url to 14 would put the driver on an unsupported combination).

Other transitive moves (patch/minor): sql-escaper 1.5.2->1.10.5 (replaces named-placeholders under mysql2 3.25), mongodb-connection-string-url 7.0.2->7.0.3, bson 7.3.4->7.4.0, @mongodb-js/saslprep 1.6.3->1.6.7, dev-only semver 6.3.1->6.3.2, @isaacs/nonrecursive-glob-match 1.1.0->1.1.10. The lockfile refresh is therefore **not** patch/minor-only: it contains the three majors above. Prisma, BullMQ and Next are unchanged.

### Mongo/Mongoose exposure and validation
- Mongoose is declared in `apps/api` but the only code that imports it, `infrastructure/database/mongodb/connection.ts` (`connectDb`), is not imported or called anywhere in `apps/api/src` or tests. The shipped API runs on PostgreSQL; no `DB_URI` is configured in the repo or CI. The Mongo/URL stack is therefore installed (and audited) but not on any executed production path today.
- Added `apps/api/tests/dependencies/mongo-compat.test.ts` (offline smoke, no server): asserts the installed versions above; parses connection strings through the new URL stack (plain, percent-encoded credentials, multi-host replica set, IPv6, `mongodb+srv`, IDN host, `MONGODB-OIDC` properties, invalid schemes); constructs `MongoClient`s without connecting, including OIDC credentials; compiles a model and validates documents; confirms a connection attempt to a closed port fails with the normal server-selection error.
- **Not exercised:** any real MongoDB server, authentication (including OIDC), replica sets, or data operations (none available here). This is an explicit residual risk, mitigated by the code path not being used. If Mongo is ever wired in, run it against a real server first.

## After (local audit run): 5 findings, 0 high / 5 moderate / 0 low; the CI audit command exits 0 locally

This is a local `npm audit` result, not CI verification: no pull request or workflow run exists for this branch yet.
Closed: axios, mysql2/prisma (high), semver, mongodb/mongoose, minimatch.
Remaining (moderate, one root advisory GHSA-r9w7-75q6-r884): cron-parser -> bullmq 5.79.2 -> @bull-board/api, /express, /ui.
Not applied: bullmq 6.9.x (the audit's only fix). It is a major upgrade that also moves cron-parser to v5 (`parseExpression` -> `CronExpressionParser`), and the S1/S2 queue and worker behaviour is tested against 5.79.2. Overriding cron-parser to 5.x under bullmq 5 would break its internal calls. Recommended follow-up: a dedicated BullMQ 6 migration issue (queues, schedulers, S1/S2 Redis tests, bull-board 8.6).
