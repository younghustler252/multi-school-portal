/* R5.2 S6.3-S6.5: static guards on the refresh and read-path code. Pure file scans. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const API = join(__dirname, "../..");
const walk = (d: string, acc: string[] = []): string[] => { for (const e of readdirSync(d)) { const p = join(d, e); statSync(p).isDirectory() ? walk(p, acc) : p.endsWith(".ts") && acc.push(p); } return acc; };
const code = (f: string) => readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
const refreshFiles = walk(join(API, "src/modules/analytics/refresh"));
const readFiles = walk(join(API, "src/modules/analytics/platform-read"));

describe("refresh and read-path static guards", () => {
    it("no human-triggered refresh exists: nothing passes trigger 'operator', no route/controller/script starts a refresh, the only enqueuer is the scheduler", () => {
        for (const f of walk(join(API, "src")).concat(walk(join(API, "scripts")))) {
            if (f.includes("/generated/")) continue;
            const c = code(f);
            if (f.endsWith("read-model.constants.ts")) continue;
            assert.doesNotMatch(c, /trigger:\s*["']operator["']/, f);
            if (!f.includes("/jobs/") && !f.includes("/refresh/")) assert.doesNotMatch(c, /runRefresh|analyticsRefreshQueue|createRefreshEngineDeps/, `${f} must not start a refresh`);
        }
        const q = code(join(API, "src/infrastructure/jobs/queues/analytics-refresh.queue.ts"));
        assert.equal((q.match(/\.add\(/g) ?? []).length, 0, "the queue file never adds an ad-hoc job");
        assert.equal(readdirSync(join(API, "scripts")).filter(f => /refresh/i.test(f)).length, 0, "no refresh script");
    });

    it("the refresh uses K = 1 and no new connection: no Pool/PrismaClient construction, no pool-size or reservation change", () => {
        for (const f of refreshFiles) assert.doesNotMatch(code(f), /new Pool\(|new PrismaClient\(|max:\s*\d|maxTenantPools\s*=|connection_limit/, f);
        assert.match(readFileSync(join(API, "src/modules/analytics/refresh/refresh.config.ts"), "utf8"), /REFRESH_TENANT_READ_CONCURRENCY = 1 as const/);
    });

    it("the read path writes nothing: no create/update/delete/upsert/executeRaw in platform-read", () => {
        for (const f of readFiles) assert.doesNotMatch(code(f), /\.(create|createMany|update|updateMany|delete|deleteMany|upsert)\(|\$executeRaw/, f);
    });

    it("refresh code reads tenants only through the S2 runner (no direct tenant client) and the platform only through the population source", () => {
        for (const f of refreshFiles) assert.doesNotMatch(code(f), /getTenantClient|tenantPoolManager\.(get|acquire)|\$queryRawUnsafe/, f);
    });

    it("logs, Sentry and queue code in the refresh path never name an identifier-bearing field", () => {
        const files = [...refreshFiles, join(API, "src/infrastructure/jobs/analytics-refresh.job.ts"), join(API, "src/infrastructure/jobs/workers/analytics-refresh.worker.ts")];
        for (const f of files) {
            const c = code(f);
            for (const m of c.matchAll(/(console\.\w+|Sentry\.\w+|signals\.emit)\(([^)]*)\)/g)) assert.doesNotMatch(m[2], /schoolId|schemaName|school\.id|candidate|\.message\b(?!\))/, `${f}: ${m[0]}`);
        }
    });

    it("the metric key and slot vocabularies stay in step with the S6.1 constants", async () => {
        const { METRIC_KEY_PATTERN, STORED_FAILURE_REASONS } = await import("../../src/modules/analytics/read-model/read-model.constants");
        const { METRIC_SLOTS } = await import("../../src/modules/analytics/refresh/refresh.slots");
        for (const s of METRIC_SLOTS) assert.match(s.metricKey, METRIC_KEY_PATTERN);
        const { FAILURE_REASONS } = await import("../../src/modules/analytics/platform-read/platform-read.compute");
        assert.deepEqual([...FAILURE_REASONS], [...STORED_FAILURE_REASONS]);
    });
});
