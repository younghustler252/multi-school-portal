/* R5.2 S6.4: the persisted-read-model response: coverage buckets, freshness, version rule, suppression, 503, audit. Pure, no database. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { computeTenantView, isUnavailable, type StoredMetricRow } from "../../src/modules/analytics/platform-read/platform-read.compute";
import { PlatformTenantAnalyticsUseCase } from "../../src/modules/analytics/platform-read/platform-tenant-analytics.usecase";
import { SCHOOL_METRIC_DEFINITIONS, PERSONAS } from "../../src/modules/analytics/school-metrics/school-metric.definitions";
import { platformStaff } from "./helpers";

const NOW = Date.parse("2026-12-30T12:00:00Z");
const MIN = 60_000;
const slots = SCHOOL_METRIC_DEFINITIONS.flatMap(d => d.dimension === "persona" ? PERSONAS.map(p => ({ key: d.key, persona: p })) : [{ key: d.key, persona: null }]);

/** All 9 rows of one school. */
function school(id: string, o: { ageMin?: number; version?: number; value?: number; fail?: string; noValue?: boolean } = {}): StoredMetricRow[] {
    const asOfMs = NOW - (o.ageMin ?? 5) * MIN;
    return slots.map(s => ({
        schoolId: id, metricKey: s.key, persona: s.persona as never, definitionVersion: o.version ?? 1,
        value: o.noValue ? null : (s.key === "has_data" ? 1 : (o.value ?? 10)), asOfMs: o.noValue ? null : asOfMs, failureReason: o.fail ?? null,
    }));
}
const many = (n: number, o = {}) => Array.from({ length: n }, (_, i) => school(`s${i}`, o)).flat();
const view = (rows: StoredMetricRow[], candidate: number, notProv = 0, version: number | null = 1) =>
    computeTenantView({ nowMs: NOW, servedVersion: version, candidateSchools: candidate, notProvisionedSchools: notProv, rows, lastRun: { finishedAtMs: NOW - MIN, outcome: "complete" } });

describe("S6.4 coverage, freshness and totals", () => {
    it("complete + fresh + >=5 schools: totals are numbers; has_data is a school count; partition holds", () => {
        const v = view(many(6), 6);
        assert.equal(v.freshness, "fresh"); assert.equal(v.coverage.complete, true);
        assert.equal(v.metrics.activeStudents.total, 60); assert.equal(v.metrics.schoolsWithData.total, 6);
        assert.equal(v.metrics.activeMemberships.GUARDIAN.total, 60);
        const c = v.coverage; assert.equal(c.readSchools + c.missingSchools + c.unreadableSchools + c.notProvisionedSchools, c.candidateSchools);
        assert.deepEqual(v.asOf, { oldest: new Date(NOW - 5 * MIN).toISOString(), newest: new Date(NOW - 5 * MIN).toISOString() });
        assert.equal(v.definitionVersion, 1);
    });
    it("unprovisioned candidate: coverage incomplete, total null, observed kept, notProvisioned counted (never zero-filled)", () => {
        const v = view(many(6), 7, 1);
        assert.equal(v.freshness, "incomplete"); assert.equal(v.coverage.notProvisionedSchools, 1);
        assert.equal(v.metrics.activeStudents.total, null); assert.equal(v.metrics.activeStudents.observed, 60);
    });
    it("first build (no rows): every provisioned school is missing; incomplete; suppressed; NOT a 503", () => {
        const v = view([], 8);
        assert.deepEqual([v.coverage.missingSchools, v.coverage.readSchools, v.freshness, isUnavailable(v)], [8, 0, "incomplete", false]);
        assert.equal(v.metrics.activeStudents.observed, null); assert.equal(v.asOf.oldest, null);
    });
    it("stale (30m < age <= 2h): still read, freshness stale, total null, staleSchools counted; > 2h is no longer read", () => {
        const rows = [...many(5), ...school("old", { ageMin: 45 })];
        const v = view(rows, 6);
        assert.deepEqual([v.freshness, v.coverage.staleSchools, v.coverage.readSchools], ["stale", 1, 6]);
        assert.equal(v.metrics.activeStudents.total, null); assert.equal(v.metrics.activeStudents.observed, 60);
        const hard = view([...many(5), ...school("dead", { ageMin: 121 })], 6);
        assert.deepEqual([hard.coverage.readSchools, hard.coverage.missingSchools, hard.freshness], [5, 1, "incomplete"]);
        assert.equal(hard.asOf.oldest, new Date(NOW - 5 * MIN).toISOString());
    });
    it("failed latest attempt with retained last-good value (within hard-stale) still counts as read", () => {
        const v = view([...many(5), ...school("r", { fail: "timeout" })], 6);
        assert.equal(v.coverage.readSchools, 6); assert.equal(v.coverage.unreadableSchools, 0);
    });
    it("failed attempt with no usable value is unreadable by closed reason; reasons sum to unreadable", () => {
        const rows = [...many(5), ...school("a", { noValue: true, fail: "timeout" }), ...school("b", { noValue: true, fail: "pool_capacity" }), ...school("c", { ageMin: 300, fail: "schema_error" })];
        const v = view(rows, 8);
        assert.equal(v.coverage.unreadableSchools, 3);
        assert.deepEqual(v.coverage.unreadableByReason, { timeout: 1, pool_capacity: 1, schema_error: 1, connection_error: 0, unknown: 0 });
        assert.equal(v.coverage.missingSchools, 0);
    });
    it("503 case: nothing read, nothing missing, at least one unreadable", () => {
        const v = view([...school("a", { noValue: true, fail: "connection_error" })], 1);
        assert.equal(isUnavailable(v), true);
        assert.equal(isUnavailable(view([...school("a", { noValue: true, fail: "connection_error" })], 2)), false, "a school still missing is not 503");
    });
    it("version consistency: rows of another version are not served; a mixed registry (null version) yields no totals", () => {
        const v = view([...many(5), ...school("v2", { version: 2 })], 6);
        assert.deepEqual([v.coverage.readSchools, v.coverage.missingSchools, v.freshness], [5, 1, "incomplete"]);
        const mixed = view(many(6), 6, 0, null);
        assert.equal(mixed.definitionVersion, null); assert.equal(mixed.metrics.activeStudents.total, null); assert.equal(mixed.coverage.readSchools, 0);
    });
    it("a school with an incomplete slot set is not read", () => {
        const rows = [...many(5), ...school("part").slice(0, 4)];
        assert.equal(view(rows, 6).coverage.readSchools, 5);
    });
});

describe("S6.4 suppression (threshold 5, never weakened)", () => {
    it("4 contributing schools: every overall metric and every persona cell is suppressed (null observed and total); 5 is released", () => {
        const four = view(many(4), 4);
        for (const c of [four.metrics.activeStudents, four.metrics.activeStaff, four.metrics.schoolsWithData, ...PERSONAS.map(p => four.metrics.activeMemberships[p])]) {
            assert.deepEqual([c.suppressed, c.observed, c.total], [true, null, null]);
        }
        assert.equal(four.coverage.readSchools, 4, "coverage metadata remains");
        const five = view(many(5), 5);
        assert.equal(five.metrics.activeStudents.suppressed, false); assert.equal(five.metrics.activeStudents.total, 50);
        assert.equal(five.suppression.minimumContributingSchools, 5);
    });
    it("a suppressed metric stays suppressed even when everything else is complete and fresh", () => {
        const v = view(many(3), 3);
        assert.equal(v.freshness, "fresh"); assert.equal(v.metrics.activeStaff.total, null);
    });
});

describe("S6.4 response privacy and audit (use case)", () => {
    const source = (rows: StoredMetricRow[], candidate: number) => ({ load: async () => ({ candidateSchools: candidate, notProvisionedSchools: 0, rows, lastRun: { finishedAtMs: NOW, outcome: "complete" as const } }) });
    const access = platformStaff({ "platform.analytics.view": "ALL" });
    it("the body holds no school id, schema name, per-school array or row", async () => {
        const events: any[] = [];
        const uc = new PlatformTenantAnalyticsUseCase({ platformReadSource: source(many(6), 6), auditService: { log: async p => { events.push(p); } } });
        const out = await uc.execute(access, {}, NOW);
        const json = JSON.stringify(out);
        assert.doesNotMatch(json, /s0|schoolId|schemaName|school_|"rows"|"schools"/);
        assert.deepEqual(Object.keys(out).sort(), ["asOf", "coverage", "definitionVersion", "freshness", "generatedAt", "metrics", "refresh", "suppression"]);
    });
    it("exactly one platform.analytics.read event per request, route + outcome only, no value", async () => {
        const events: any[] = [];
        const uc = new PlatformTenantAnalyticsUseCase({ platformReadSource: source(many(6), 6), auditService: { log: async p => { events.push(p); } } });
        await uc.execute(access, { ipAddress: "1.2.3.4" }, NOW);
        assert.equal(events.length, 1);
        assert.equal(events[0].action, "platform.analytics.read"); assert.equal(events[0].schoolId, null);
        assert.deepEqual(events[0].newValue, { route: "tenant", outcome: "success" });
    });
    it("503 TENANT_AGGREGATION_UNAVAILABLE is audited as outcome error with NO error code; an audit failure never fails the read", async () => {
        const events: any[] = [];
        const bad = new PlatformTenantAnalyticsUseCase({ platformReadSource: source(school("a", { noValue: true, fail: "timeout" }), 1), auditService: { log: async p => { events.push(p); } } });
        await assert.rejects(() => bad.execute(access, {}, NOW), (e: any) => e.statusCode === 503 && e.code === "TENANT_AGGREGATION_UNAVAILABLE" && !JSON.stringify(e.details).includes('"a"'));
        assert.deepEqual(events[0].newValue, { route: "tenant", outcome: "error" });
        const flaky = new PlatformTenantAnalyticsUseCase({ platformReadSource: source(many(6), 6), auditService: { log: async () => { throw new Error("audit down"); } } });
        assert.equal((await flaky.execute(access, {}, NOW)).freshness, "fresh");
    });
    it("REGRESSION: an arbitrary error code or message from a thrown exception can never enter the audit record", async () => {
        const hostile = Object.assign(new Error("relation \"school_secret.Student\" does not exist"), { code: "SELECT * FROM school_secret; DROP -- " + "x".repeat(500) });
        for (const thrown of [hostile, Object.assign(new Error("boom"), { code: "P2021" }), "plain string", { code: 42 }, null]) {
            const events: any[] = [];
            const uc = new PlatformTenantAnalyticsUseCase({ platformReadSource: { load: async () => { throw thrown; } }, auditService: { log: async p => { events.push(p); } } });
            await assert.rejects(() => uc.execute(access, {}, NOW));
            assert.equal(events.length, 1);
            assert.deepEqual(events[0].newValue, { route: "tenant", outcome: "error" });
            assert.doesNotMatch(JSON.stringify(events[0]), /school_secret|SELECT|P2021|errorCode|boom|xxxx/);
        }
    });
    it("the read path imports no tenant client, context or pool (static)", async () => {
        const { readFileSync, readdirSync } = await import("node:fs");
        const dir = "src/modules/analytics/platform-read";
        for (const f of readdirSync(dir)) {
            const src = readFileSync(`${dir}/${f}`, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
            assert.doesNotMatch(src, /withTenantTransaction|getTenantClient|TenantContext|tenantPoolManager|generated\/tenant|PrismaTenantReadRunner|readSchoolMetrics|createTenantAggregator/, f);
        }
    });
});
