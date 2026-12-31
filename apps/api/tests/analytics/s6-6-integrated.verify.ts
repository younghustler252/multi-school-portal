/* R5.2 S6.6 (#212): integrated S6.3-S6.5 path at 120 synthetic schools on a disposable PostgreSQL.
   Real: refresh composition and production limits, lease, tenant runner and readers, read-model store, platform read source and use case.
   Faked: run control, signal sink, audit sink. CORRECTNESS AND BOUNDED BEHAVIOUR ONLY: no performance, capacity or D15 claim.
   NOT a *.test.ts file, so `npm test` never picks it up: a sweep works on the WHOLE public School table and one global lease, so it
   must not share the database with other test files. Run it alone with `npm run test:s6-6`. It refuses a database that already holds
   schools or analytics rows, deletes only after that check has passed, and fails if anything it created is left behind. Approved fixtures (G0-C C1/C2): docs/audit/analytics-s6-g0-closure.md. */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Pool } from "pg";
import { assertDisposableTarget } from "../../scripts/lib/disposable-database";
import { cleanupAll } from "../helpers/cleanup";
import { createTestSchool, skipReason, testDatabaseUrl, type TestSchool } from "../helpers/test-database";
import { runRefresh, type RefreshEngineDeps } from "../../src/modules/analytics/refresh/refresh-engine";
import { consoleRefreshSignals } from "../../src/modules/analytics/refresh/refresh.signals";
import { FRESHNESS_POLICY, refreshEnabledByEnv } from "../../src/modules/analytics/refresh/refresh.config";

/* C2 sizes. The split of memberships by persona is this fixture's assumption: STAFF = staff, the rest half STUDENT, half GUARDIAN. */
const SIZES = [
    { count: 80, students: 250, staff: 25, memberships: 250, payments: 1_000 },
    { count: 30, students: 1_000, staff: 100, memberships: 1_000, payments: 5_000 },
    { count: 10, students: 3_000, staff: 300, memberships: 3_000, payments: 20_000 },
] as const;
const profiles = SIZES.flatMap(s => Array.from({ length: s.count }, () => s));
const active = (n: number) => n - Math.floor(n / 10);   // every 10th row is inactive / suspended

interface Fixture { id: string; tenant: TestSchool; size: typeof SIZES[number]; status: "active" | "suspended"; provisioned: boolean }

describe("S6.6 integrated refresh and read path at 120 synthetic schools", () => {
    const tag = randomBytes(4).toString("hex");
    const schools: Fixture[] = [];
    const excluded: string[] = [];
    const tenants: TestSchool[] = [];    // registered before seeding, so a failed setup still drops its schema
    let ownsDatabase = false;            // true only once the database was proven empty
    const logs: string[] = [];
    let pool: Pool;
    let prisma: typeof import("../../src/infrastructure/database/prisma/prisma.client")["prisma"];
    let deps: (enabled?: () => boolean) => RefreshEngineDeps;
    let view: (nowMs?: number) => Promise<any>;

    const sql = async (q: string, p: unknown[] = []) => (await pool.query(q, p)).rows;
    const inScope = () => schools.filter(s => s.status === "active" || s.status === "suspended");
    const expected = () => {
        const read = inScope().filter(s => s.provisioned);
        const sum = (f: (s: Fixture["size"]) => number) => read.reduce((a, s) => a + f(s.size), 0);
        const split = (z: Fixture["size"]) => { const rest = z.memberships - z.staff; return { STAFF: z.staff, STUDENT: Math.ceil(rest / 2), GUARDIAN: Math.floor(rest / 2) }; };
        return {
            read: read.length, students: sum(z => active(z.students)), staff: sum(z => active(z.staff)),
            memberships: { STAFF: sum(z => active(split(z).STAFF)), STUDENT: sum(z => active(split(z).STUDENT)), GUARDIAN: sum(z => active(split(z).GUARDIAN)) },
        };
    };
    const assertTotals = (v: any, key: "total" | "observed") => {
        const e = expected();
        assert.equal(v.metrics.activeStudents[key], e.students);
        assert.equal(v.metrics.activeStaff[key], e.staff);
        assert.equal(v.metrics.schoolsWithData[key], e.read);
        for (const p of ["STAFF", "STUDENT", "GUARDIAN"] as const) assert.equal(v.metrics.activeMemberships[p][key], e.memberships[p], p);
    };
    const assertNoIdentifiers = (text: string) => {
        for (const s of schools) assert.ok(!text.includes(s.id) && !text.includes(s.tenant.schemaName), "no school id or schema name");
    };

    const seed = async (schema: string, z: Fixture["size"]) => {
        const c = await pool.connect();
        const rest = z.memberships - z.staff;
        try {
            await c.query(`SET search_path TO "${schema}"`);
            await c.query(`INSERT INTO "Branch"(id,name,code,"isMain","updatedAt") VALUES ('b','Synthetic Main','SYN',true,now())`);
            await c.query(`INSERT INTO "LedgerAccount"(id,code,name,type,"updatedAt") VALUES ('la','SYN-1000','Synthetic cash','ASSET',now())`);
            await c.query(`INSERT INTO "Student"(id,"firstName","lastName","address","branchId","isActive","updatedAt") SELECT 's'||g,'Synthetic','S'||g,'x','b',(g%10<>0),now() FROM generate_series(1,$1::int) g`, [z.students]);
            await c.query(`INSERT INTO "Staff"(id,"userId","firstName","lastName","isActive","updatedAt") SELECT 't'||g,'ut'||g,'Synthetic','T'||g,(g%10<>0),now() FROM generate_series(1,$1::int) g`, [z.staff]);
            for (const [persona, n] of [["STAFF", z.staff], ["STUDENT", Math.ceil(rest / 2)], ["GUARDIAN", Math.floor(rest / 2)]] as const)
                await c.query(`INSERT INTO "Membership"(id,"userId",persona,"personaEntityId",status,"updatedAt") SELECT $2::text||g,'u'||$2::text||g,$2::text::"Persona",'pe'||$2::text||g,CASE WHEN g%10=0 THEN 'suspended'::"MembershipStatus" ELSE 'active'::"MembershipStatus" END,now() FROM generate_series(1,$1::int) g`, [n, persona]);
            await c.query(`INSERT INTO "Payment"(id,method,"amountKobo","unallocatedKobo","accountId",status,"paidAt","updatedAt") SELECT 'p'||g,'cash',500000,0,'la','CONFIRMED',now(),now() FROM generate_series(1,$1::int) g`, [z.payments]);
            for (const t of ["Student", "Staff", "Membership", "Payment"]) await c.query(`ANALYZE "${t}"`);
        } finally { await c.query("RESET search_path"); c.release(); }
    };
    const mkSchool = async (i: number, status: string, schemaName: string | null) => (await prisma.school.create({
        data: { name: `S6.6 ${i} ${tag}`, subdomain: `s66-${i}-${tag}`, email: `s66-${i}-${tag}@example.test`, status: status as never, isActive: true, schemaName, schemaProvisionedAt: schemaName ? new Date() : null } as never,
        select: { id: true },
    })).id;
    const setState = async (s: Fixture, status: Fixture["status"], provisioned: boolean) => {
        s.status = status; s.provisioned = provisioned;
        await prisma.school.update({ where: { id: s.id }, data: { status: status as never, schemaName: provisioned ? s.tenant.schemaName : null, schemaProvisionedAt: provisioned ? new Date() : null } });
    };

    before(async () => {
        assert.ok(testDatabaseUrl, skipReason);                  // invoked on purpose: a missing database is a failure, not a skip
        assertDisposableTarget(testDatabaseUrl);                 // before any connection is opened
        pool = new Pool({ connectionString: testDatabaseUrl, max: 2 });
        ({ prisma } = await import("../../src/infrastructure/database/prisma/prisma.client"));
        const [found] = await sql(`SELECT (SELECT count(*) FROM "School")::int AS schools, (SELECT count(*) FROM "AnalyticsSchoolMetric")::int AS metrics, (SELECT count(*) FROM "AnalyticsRefreshRun")::int AS runs`);
        assert.deepEqual(found, { schools: 0, metrics: 0, runs: 0 }, "needs an empty, migrated database: run before the rest of the suite");
        ownsDatabase = true;

        const { createRefreshEngineDeps } = await import("../../src/modules/analytics/refresh/create-refresh-engine");
        const { PrismaPlatformReadSource } = await import("../../src/modules/analytics/platform-read/platform-read.source");
        const { PlatformTenantAnalyticsUseCase } = await import("../../src/modules/analytics/platform-read/platform-tenant-analytics.usecase");
        deps = (on = () => true) => createRefreshEngineDeps({ enabled: async () => on() }, consoleRefreshSignals(l => logs.push(l)));
        const usecase = new PlatformTenantAnalyticsUseCase({ platformReadSource: new PrismaPlatformReadSource(), auditService: { log: async () => undefined } });
        view = (nowMs = Date.now()) => usecase.execute({ userId: "synthetic-operator" } as never, {}, nowMs);

        for (let i = 0; i < profiles.length; i++) {
            const tenant = await createTestSchool();
            tenants.push(tenant);
            await seed(tenant.schemaName, profiles[i]);
            const status = i % 5 === 4 ? "suspended" : "active";                // 24 of 120, spread over all sizes
            schools.push({ id: await mkSchool(i, status, tenant.schemaName), tenant, size: profiles[i], status, provisioned: true });
        }
        excluded.push(await mkSchool(900, "pending", null), await mkSchool(901, "deactivated", null));
    }, { timeout: 600_000 });

    after(async () => {
        try {
            if (!ownsDatabase) return;
            let ids: string[] = [];
            await cleanupAll([
                // By this run's tag, so a school created just before a failure is removed too.
                { label: "list synthetic schools", run: async () => { ids = (await sql(`SELECT id FROM "School" WHERE subdomain LIKE $1`, [`s66-%-${tag}`])).map(r => r.id); } },
                { label: "delete metric rows", run: () => sql(`DELETE FROM "AnalyticsSchoolMetric" WHERE "schoolId" = ANY($1)`, [ids]) },
                { label: "delete refresh runs", run: () => sql(`DELETE FROM "AnalyticsRefreshRun"`) },   // empty at the start: every run is ours
                { label: "delete synthetic schools", run: () => prisma.school.deleteMany({ where: { id: { in: ids } } }) },
                ...tenants.map(t => ({ label: `drop schema ${t.schemaName}`, run: () => t.drop() })),
            ], async () => {
                const [n] = await sql(`SELECT (SELECT count(*) FROM "School")::int AS schools, (SELECT count(*) FROM "AnalyticsSchoolMetric")::int AS metrics, (SELECT count(*) FROM "AnalyticsRefreshRun")::int AS runs`);
                const schemas = await sql(`SELECT nspname FROM pg_namespace WHERE nspname = ANY($1)`, [tenants.map(t => t.schemaName)]);
                return [...Object.entries(n).filter(([, count]) => count !== 0).map(([what, count]) => `${count} ${what}`), ...schemas.map(r => `schema ${r.nspname}`)];
            });
        } catch (e) {
            // Node 22 reports a failing `after` hook but still exits 0, so set the status ourselves. This only reaches the shell
            // because `test:s6-6` executes this file directly; under `--test` the runner ignores it.
            process.exitCode = 1;
            throw e;
        } finally {
            const { disconnectPrisma } = await import("../../src/infrastructure/database/prisma/prisma.client");
            await disconnectPrisma();
            await pool?.end();
        }
    }, { timeout: 600_000 });

    it("primary population (96 active + 24 suspended): every school is read and the platform totals reconcile", async (t) => {
        assert.deepEqual([schools.filter(s => s.status === "active").length, schools.filter(s => s.status === "suspended").length], [96, 24]);
        const started = performance.now();
        const run = await runRefresh(deps());
        t.diagnostic(`sweep ${Math.round(performance.now() - started)} ms (informational only, NOT a capacity or 12-minute gate result)`);
        assert.deepEqual([run.outcome, run.counts!.candidateSchools, run.counts!.readSchools, run.notAttemptedSchools], ["complete", 120, 120, 0]);
        const v = await view();
        assert.equal(v.freshness, "fresh");
        assert.equal(v.coverage.complete, true);
        assertTotals(v, "total");
        assertNoIdentifiers(JSON.stringify(v) + logs.join("\n"));
    });

    it("freshness: stale after 30 minutes (no total), not counted as read after 2 hours", async () => {
        const stale = await view(Date.now() + FRESHNESS_POLICY.staleAfterMs + 60_000);
        assert.deepEqual([stale.freshness, stale.coverage.staleSchools, stale.metrics.activeStudents.total], ["stale", 120, null]);
        assertTotals(stale, "observed");
        const gone = await view(Date.now() + FRESHNESS_POLICY.hardStaleAfterMs + 60_000);
        assert.deepEqual([gone.coverage.readSchools, gone.coverage.missingSchools, gone.metrics.activeStudents.observed], [0, 120, null]);
    });

    it("overlap is refused; disable stops between schools; the next sweep resumes with the schools not reached", async () => {
        let release!: () => void, entered!: () => void;
        const gate = new Promise<void>(r => { release = r; }), reading = new Promise<void>(r => { entered = r; });
        let reads = 0;
        const d = deps(() => reads < 40);
        const reader = d.reader;
        const done: string[] = [];
        const first = runRefresh({ ...d, reader: { read: async (c, l) => { if (reads === 0) { entered(); await gate; } const out = await reader.read(c, l); reads++; done.push(c.id); return out; } } });
        await reading;
        assert.equal((await runRefresh(deps())).skipReason, "lease_held");
        release();
        const stopped = await first;
        assert.deepEqual([stopped.outcome, stopped.stopReason, stopped.counts!.readSchools, stopped.notAttemptedSchools], ["aborted", "disabled", 40, 80]);

        const order: string[] = [];
        const next = deps();
        const resumed = await runRefresh({ ...next, reader: { read: (c, l) => { order.push(c.id); return next.reader.read(c, l); } } });
        assert.equal(resumed.outcome, "complete");
        assert.equal(order.length, 120);
        assert.ok(order.slice(0, 80).every(id => !done.includes(id)), "the 80 schools not reached are read before the 40 already read");
    });

    it("the emergency env switch skips the sweep without opening a run", async () => {
        const count = async () => (await sql(`SELECT count(*)::int AS n FROM "AnalyticsRefreshRun"`))[0].n;
        const n = await count();
        const run = await runRefresh(deps(() => refreshEnabledByEnv({ ANALYTICS_REFRESH_ENABLED: "false" })));
        assert.deepEqual([run.status, run.skipReason, await count()], ["skipped", "disabled", n]);
    });

    it("recovery: a run left open by a dead worker is aborted and the sweep proceeds", async () => {
        const [dead] = await sql(`INSERT INTO "AnalyticsRefreshRun"(id,"definitionVersion",trigger,"startedAt") VALUES (gen_random_uuid()::text,1,'schedule',now() - interval '1 hour') RETURNING id`);
        const run = await runRefresh(deps());
        assert.equal(run.outcome, "complete");
        assert.equal((await sql(`SELECT outcome FROM "AnalyticsRefreshRun" WHERE id=$1`, [dead.id]))[0].outcome, "aborted");
        assert.match(logs.join("\n"), /"expiredLeasesRecovered":1/);
    });

    it("an unreadable school keeps its last good value, is counted by a closed reason and leaks nothing", async () => {
        const schema = schools[0].tenant.schemaName;
        logs.length = 0;
        await sql(`ALTER TABLE "${schema}"."Payment" RENAME TO "Payment_hidden"`);
        try {
            const run = await runRefresh(deps());
            assert.deepEqual([run.outcome, run.counts!.readSchools, run.counts!.unreadableSchools, run.counts!.unreadableSchemaError], ["partial", 119, 1, 1]);
            const v = await view();
            assert.equal(v.coverage.readSchools, 120, "the retained last-good value still counts while inside the hard-stale limit");
            assertNoIdentifiers(JSON.stringify(v) + logs.join("\n"));
            assert.doesNotMatch(logs.join("\n"), /Payment|relation|does not exist/);
        } finally { await sql(`ALTER TABLE "${schema}"."Payment_hidden" RENAME TO "Payment"`); }
    });

    it("lifecycle population (90 + 20 provisioned, 5 + 5 unprovisioned): incomplete, accounted, rows removed, no total", async () => {
        const act = schools.filter(s => s.status === "active"), sus = schools.filter(s => s.status === "suspended");
        for (const s of act.slice(0, 5)) await setState(s, "active", false);
        await setState(act[5], "suspended", true);
        for (const s of sus.slice(0, 5)) await setState(s, "suspended", false);
        const n = (status: string, provisioned: boolean) => schools.filter(s => s.status === status && s.provisioned === provisioned).length;
        assert.deepEqual([n("active", true), n("suspended", true), n("active", false), n("suspended", false)], [90, 20, 5, 5]);

        const run = await runRefresh(deps());
        assert.deepEqual([run.outcome, run.counts!.candidateSchools, run.counts!.readSchools, run.counts!.notProvisionedSchools], ["partial", 120, 110, 10]);
        const v = await view();
        assert.deepEqual([v.freshness, v.coverage.readSchools, v.coverage.notProvisionedSchools, v.coverage.missingSchools, v.coverage.complete, v.metrics.activeStudents.total], ["incomplete", 110, 10, 0, false, null]);
        assertTotals(v, "observed");
        const hidden = [...schools.filter(s => !s.provisioned).map(s => s.id), ...excluded];
        assert.equal((await sql(`SELECT count(*)::int AS n FROM "AnalyticsSchoolMetric" WHERE "schoolId" = ANY($1)`, [hidden]))[0].n, 0);
    });

    it("suppression: with four contributing schools no metric value is returned", async () => {
        for (const s of schools.filter(s => s.provisioned).slice(4)) await setState(s, s.status, false);
        await runRefresh(deps());
        const v = await view();
        assert.equal(v.coverage.readSchools, 4);
        for (const cell of [v.metrics.activeStudents, v.metrics.activeStaff, v.metrics.schoolsWithData, ...Object.values<any>(v.metrics.activeMemberships)])
            assert.deepEqual([cell.suppressed, cell.observed, cell.total], [true, null, null]);
    });
});
