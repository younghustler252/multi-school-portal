/* R5.2 S6.3: the refresh store and an end-to-end sweep against a disposable PostgreSQL (runs only with TEST_DATABASE_URL).
   Real: public tables from `prisma migrate deploy`, the lease, the conditional upsert, the real PrismaTenantReadRunner on synthetic tenant schemas.
   Scoped: the candidate list is a fixed list of the schools THIS file creates (the shared test database may hold other tests' schools).
   CORRECTNESS ONLY: no performance, capacity or D15 claim. All fixtures are synthetic and disposable. */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Pool } from "pg";
import { createTestSchool, dbTestsEnabled, skipReason, testDatabaseUrl, type TestSchool } from "../helpers/test-database";
import { METRIC_SLOTS } from "../../src/modules/analytics/refresh/refresh.slots";
import { DEFAULT_REFRESH_LIMITS } from "../../src/modules/analytics/refresh/refresh.config";
import { runRefresh } from "../../src/modules/analytics/refresh/refresh-engine";
import { consoleRefreshSignals } from "../../src/modules/analytics/refresh/refresh.signals";
import type { SchoolMetricValue } from "../../src/modules/analytics/school-metrics/school-metric.readings";
import type { TenantCandidate } from "../../src/modules/analytics/refresh/refresh.ports";

describe("S6.3 refresh store and end-to-end sweep (PostgreSQL)", { skip: dbTestsEnabled ? false : skipReason }, () => {
    const tag = randomBytes(4).toString("hex");
    let pool: Pool;
    let prisma: typeof import("../../src/infrastructure/database/prisma/prisma.client")["prisma"];
    let store: import("../../src/modules/analytics/refresh/read-model.store").PrismaReadModelStore;
    const created: string[] = [];
    const tenants: TestSchool[] = [];
    const logs: string[] = [];

    const mkSchool = async (name: string, o: { status?: string; schemaName?: string | null; provisioned?: boolean } = {}) => {
        const s = await prisma.school.create({ data: { name: `S6.3 ${name} ${tag}`, subdomain: `s63-${name}-${tag}`, email: `s63-${name}-${tag}@example.test`, status: (o.status ?? "active") as never, isActive: true,
            schemaName: o.schemaName === undefined ? `s63_${name}_${tag}` : o.schemaName, schemaProvisionedAt: o.provisioned === false || o.schemaName === null ? null : new Date() } as never, select: { id: true } });
        created.push(s.id); return s.id;
    };
    const values = (v: number): SchoolMetricValue[] => METRIC_SLOTS.map(s => ({ metricKey: s.metricKey, persona: s.persona, definitionVersion: s.definitionVersion, value: s.metricKey === "has_data" ? Math.min(v, 1) : v }));
    const rows = async (schoolId: string) => (await pool.query(`SELECT "metricKey",persona,"definitionVersion",value,"asOf",status,"lastFailureReason","lastAttemptAt" FROM "AnalyticsSchoolMetric" WHERE "schoolId"=$1 ORDER BY "metricKey",persona`, [schoolId])).rows;
    const openRun = async (startedAt: Date, outcome: string | null = null) => (await pool.query(`INSERT INTO "AnalyticsRefreshRun"(id,"definitionVersion",trigger,"startedAt","finishedAt",outcome) VALUES (gen_random_uuid()::text,1,'schedule',$1,$2,$3) RETURNING id`, [startedAt, outcome ? startedAt : null, outcome])).rows[0].id as string;

    before(async () => {
        pool = new Pool({ connectionString: testDatabaseUrl, max: 2 });
        ({ prisma } = await import("../../src/infrastructure/database/prisma/prisma.client"));
        const { PrismaReadModelStore } = await import("../../src/modules/analytics/refresh/read-model.store");
        store = new PrismaReadModelStore(prisma);
        await pool.query(`DELETE FROM "AnalyticsRefreshRun" WHERE "finishedAt" IS NULL`);        // a crashed earlier run of this suite must not hold the lease
    });
    after(async () => {
        await pool.query(`DELETE FROM "AnalyticsSchoolMetric" WHERE "schoolId" = ANY($1)`, [created]);
        await pool.query(`DELETE FROM "AnalyticsRefreshRun" WHERE "finishedAt" IS NULL OR "startedAt" < now() - interval '7 days'`);
        await prisma.school.deleteMany({ where: { id: { in: created } } });
        await pool.end();
        for (const t of tenants) await t.drop();
    });

    describe("lease", () => {
        const now = () => new Date();
        it("one open run holds the lease; closing it frees it", async () => {
            const a = await store.acquireLease({ definitionVersion: 1, trigger: "schedule", now: now(), leaseTtlMs: 60_000 });
            assert.equal(a.status, "acquired");
            assert.deepEqual(await store.acquireLease({ definitionVersion: 1, trigger: "schedule", now: now(), leaseTtlMs: 60_000 }), { status: "held" });
            if (a.status !== "acquired") return;
            const counts = { candidateSchools: 0, readSchools: 0, notProvisionedSchools: 0, unreadableSchools: 0, unreadableTimeout: 0, unreadablePoolCapacity: 0, unreadableSchemaError: 0, unreadableConnection: 0, unreadableUnknown: 0 };
            assert.equal(await store.finishRun({ runId: a.runId, finishedAt: now(), outcome: "complete", counts }), true);
            assert.equal(await store.finishRun({ runId: a.runId, finishedAt: now(), outcome: "partial", counts }), false, "a closed run is never overwritten");
            const b = await store.acquireLease({ definitionVersion: 1, trigger: "schedule", now: now(), leaseTtlMs: 60_000 });
            assert.equal(b.status, "acquired");
            if (b.status === "acquired") await store.finishRun({ runId: b.runId, finishedAt: now(), outcome: "complete", counts });
        });
        it("concurrent acquisitions: exactly one wins (advisory lock serialises the check-and-insert)", async () => {
            const results = await Promise.all(Array.from({ length: 6 }, () => store.acquireLease({ definitionVersion: 1, trigger: "schedule", now: now(), leaseTtlMs: 60_000 })));
            const won = results.filter(r => r.status === "acquired");
            assert.equal(won.length, 1); assert.equal(results.filter(r => r.status === "held").length, 5);
            await pool.query(`UPDATE "AnalyticsRefreshRun" SET "finishedAt"=now(), outcome='aborted' WHERE id=$1`, [(won[0] as { runId: string }).runId]);
        });
        it("an expired open run (worker died) is closed as aborted and the lease is taken; a Redis reset changes nothing because the lease is in the database", async () => {
            const dead = await openRun(new Date(Date.now() - 3_600_000));
            const r = await store.acquireLease({ definitionVersion: 1, trigger: "schedule", now: now(), leaseTtlMs: 12 * 60_000 });
            assert.equal(r.status, "acquired"); assert.equal(r.status === "acquired" && r.expiredLeasesRecovered, 1);
            const d = (await pool.query(`SELECT outcome,"finishedAt" IS NOT NULL AS done FROM "AnalyticsRefreshRun" WHERE id=$1`, [dead])).rows[0];
            assert.deepEqual([d.outcome, d.done], ["aborted", true]);
            if (r.status === "acquired") await pool.query(`UPDATE "AnalyticsRefreshRun" SET "finishedAt"=now(), outcome='aborted' WHERE id=$1`, [r.runId]);
        });
    });

    describe("writes", () => {
        let run: string;
        before(async () => { run = await openRun(new Date(), null); });
        after(async () => { await pool.query(`UPDATE "AnalyticsRefreshRun" SET "finishedAt"=now(), outcome='aborted' WHERE id=$1`, [run]); });

        it("idempotent upsert: one row per slot; a newer asOf replaces, an older or equal asOf does not", async () => {
            const id = await mkSchool("w1");
            await store.saveRead({ runId: run, schoolId: id, asOf: new Date("2026-12-30T10:00:00Z"), values: values(5) });
            await store.saveRead({ runId: run, schoolId: id, asOf: new Date("2026-12-30T10:00:00Z"), values: values(5) });
            await store.saveRead({ runId: run, schoolId: id, asOf: new Date("2026-12-30T09:00:00Z"), values: values(99) });
            let r = await rows(id);
            assert.equal(r.length, 9); assert.ok(r.every(x => x.status === "ok" && (x.metricKey === "has_data" ? x.value === 1 : x.value === 5)));
            await store.saveRead({ runId: run, schoolId: id, asOf: new Date("2026-12-30T10:15:00Z"), values: values(7) });
            r = await rows(id);
            assert.equal(r.length, 9); assert.ok(r.every(x => x.metricKey === "has_data" || x.value === 7)); assert.equal(r[0].asOf.toISOString(), "2026-12-30T10:15:00.000Z");
        });
        it("has_data is stored as 0/1", async () => {
            const id = await mkSchool("w2");
            await store.saveRead({ runId: run, schoolId: id, asOf: new Date(), values: values(0) });
            assert.deepEqual((await rows(id)).filter(x => x.metricKey === "has_data").map(x => x.value), [0]);
        });
        it("a failed FIRST attempt stores value-less failed rows (constraints hold); a later success restores ok", async () => {
            const id = await mkSchool("w3");
            await store.saveFailure({ runId: run, schoolId: id, reason: "timeout", at: new Date(), definitionVersion: 1 });
            let r = await rows(id);
            assert.equal(r.length, 9); assert.ok(r.every(x => x.value === null && x.asOf === null && x.status === "last_attempt_failed" && x.lastFailureReason === "timeout"));
            await store.saveRead({ runId: run, schoolId: id, asOf: new Date(), values: values(3) });
            r = await rows(id);
            assert.ok(r.every(x => x.status === "ok" && x.lastFailureReason === null && x.value !== null));
        });
        it("a failure after a success RETAINS the last good value and its asOf", async () => {
            const id = await mkSchool("w4");
            await store.saveRead({ runId: run, schoolId: id, asOf: new Date("2026-12-30T10:00:00Z"), values: values(4) });
            await store.saveFailure({ runId: run, schoolId: id, reason: "pool_capacity", at: new Date(), definitionVersion: 1 });
            const r = await rows(id);
            assert.ok(r.every(x => x.status === "last_attempt_failed" && x.lastFailureReason === "pool_capacity" && x.asOf?.toISOString() === "2026-12-30T10:00:00.000Z" && x.value !== null));
        });
        it("rows of schools that are not provisioned candidates are removed; the kept school's rows stay", async () => {
            const keep = await mkSchool("k1"), gone = await mkSchool("k2");
            for (const id of [keep, gone]) await store.saveRead({ runId: run, schoolId: id, asOf: new Date(), values: values(1) });
            const n = await store.removeRowsOutsideProvisioned([keep]);
            assert.ok(n >= 9); assert.equal((await rows(gone)).length, 0); assert.equal((await rows(keep)).length, 9);
        });
        it("superseded versions are removed; run summaries older than retention are purged, recent and open runs are kept", async () => {
            const id = await mkSchool("v1");
            await store.saveRead({ runId: run, schoolId: id, asOf: new Date(), values: values(1) });
            await pool.query(`INSERT INTO "AnalyticsSchoolMetric"(id,"schoolId","metricKey",persona,"definitionVersion",value,"asOf","updatedAt") VALUES (gen_random_uuid()::text,$1,'active_students',NULL,2,1,now(),now())`, [id]);
            assert.ok(await store.removeSupersededRows(1) >= 1);
            assert.deepEqual((await rows(id)).map(x => x.definitionVersion).filter(v => v !== 1), []);
            const old = await openRun(new Date(Date.now() - 45 * 86_400_000), "complete"), recent = await openRun(new Date(Date.now() - 86_400_000), "complete");
            await store.purgeRunsOlderThan(new Date(Date.now() - DEFAULT_REFRESH_LIMITS.runRetentionDays * 86_400_000));
            const left = (await pool.query(`SELECT id FROM "AnalyticsRefreshRun" WHERE id = ANY($1)`, [[old, recent, run]])).rows.map(r => r.id);
            assert.deepEqual(left.sort(), [recent, run].sort());
            await pool.query(`DELETE FROM "AnalyticsRefreshRun" WHERE id=$1`, [recent]);
        });
    });

    describe("end-to-end sweep with the real tenant runner (synthetic tenants)", () => {
        const sweep = async (candidates: TenantCandidate[]) => {
            const { PrismaTenantReadRunner } = await import("../../src/modules/analytics/tenant-aggregation/prisma-tenant-read.runner");
            const { withTenantTransaction } = await import("../../src/infrastructure/database/prisma/prisma.client");
            const { PrismaSchoolMetricsReader } = await import("../../src/modules/analytics/refresh/prisma-school-metrics.reader");
            return runRefresh({
                store, population: { listCandidates: async () => candidates, stillUnchanged: async () => new Set() },
                reader: new PrismaSchoolMetricsReader(new PrismaTenantReadRunner((fn, o) => withTenantTransaction(fn, o))),
                pressure: { sample: () => ({ capacityWaiters: 0, connectionsWaiting: 0 }) }, control: { enabled: async () => true },
                signals: consoleRefreshSignals(l => logs.push(l)), limits: { ...DEFAULT_REFRESH_LIMITS, perSchoolTimeoutMs: 15_000 },
            });
        };
        it("partial sweep over two healthy tenants, one broken schema and one unprovisioned school; then deactivation removes rows; no identifier is logged", async () => {
            const t1 = await createTestSchool(), t2 = await createTestSchool(); tenants.push(t1, t2);
            const id1 = await mkSchool("e1", { schemaName: t1.schemaName }), id2 = await mkSchool("e2", { schemaName: t2.schemaName });
            const idBroken = await mkSchool("e3", { schemaName: `s63_missing_${tag}` }), idUnprov = await mkSchool("e4", { schemaName: null });
            const cands: TenantCandidate[] = [
                { id: id1, schemaName: t1.schemaName, provisioned: true }, { id: id2, schemaName: t2.schemaName, provisioned: true },
                { id: idBroken, schemaName: `s63_missing_${tag}`, provisioned: true }, { id: idUnprov, schemaName: null, provisioned: false },
            ];
            const first = await sweep(cands);
            assert.equal(first.status, "ran"); assert.equal(first.outcome, "partial");
            assert.deepEqual([first.counts!.candidateSchools, first.counts!.readSchools, first.counts!.unreadableSchools, first.counts!.notProvisionedSchools, first.counts!.unreadableSchemaError], [4, 2, 1, 1, 1]);
            const r1 = await rows(id1), rb = await rows(idBroken);
            assert.equal(r1.length, 9); assert.ok(r1.every(x => x.status === "ok"));
            assert.ok(rb.length === 9 && rb.every(x => x.status === "last_attempt_failed" && x.lastFailureReason === "schema_error" && x.value === null));
            assert.equal((await rows(idUnprov)).length, 0);
            const run = (await pool.query(`SELECT outcome,"candidateSchools","readSchools","unreadableSchemaError","notProvisionedSchools" FROM "AnalyticsRefreshRun" ORDER BY "startedAt" DESC LIMIT 1`)).rows[0];
            assert.deepEqual([run.outcome, run.candidateSchools, run.readSchools, run.unreadableSchemaError, run.notProvisionedSchools], ["partial", 4, 2, 1, 1]);

            const asOf1 = (await rows(id1))[0].asOf.getTime();
            await new Promise(r => setTimeout(r, 15));
            const second = await sweep(cands);
            assert.equal(second.counts!.readSchools, 2);
            assert.equal((await rows(id1)).length, 9, "still one row per slot");
            assert.ok((await rows(id1))[0].asOf.getTime() > asOf1, "asOf advanced");

            // deactivation: the school leaves the candidate list; its rows are gone after ONE sweep
            await prisma.school.update({ where: { id: id2 }, data: { status: "deactivated" as never } });
            const third = await sweep(cands.filter(c => c.id !== id2));
            assert.equal(third.counts!.candidateSchools, 3);
            assert.equal((await rows(id2)).length, 0);

            const dump = logs.join("\n");
            for (const secret of [id1, id2, idBroken, t1.schemaName, t2.schemaName, `s63_missing_${tag}`]) assert.ok(!dump.includes(secret), "no school id or schema name in the logs");
            assert.match(dump, /"event":"run_finished"/);
        });
    });
});
