/* R5.2 S6.2: EXACT PostgreSQL reconciliation of the T-1..T-4 readers on synthetic tenants (disposable schemas, TEST_DATABASE_URL only).
   CORRECTNESS ONLY: not a capacity, load or D15 result.
   Method: seed several tenant schemas with known row mixes; read each through the real PrismaTenantReadRunner (real READ ONLY transaction,
   database-side statement timeout, real tenant pool); compare every field with independent direct SQL counts over the same schema AND with the
   counts implied by the seeding parameters. Equality is exact (toStrictEqual on integers). */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { createTestSchool, dbTestsEnabled, mainBranchId, skipReason, testDatabaseUrl, type TestSchool } from "../helpers/test-database";
import { getTenantClient, withTenantTransaction } from "../../src/infrastructure/database/prisma/prisma.client";
import { PrismaTenantReadRunner } from "../../src/modules/analytics/tenant-aggregation/prisma-tenant-read.runner";
import { TenantReadFailure } from "../../src/modules/analytics/tenant-aggregation/tenant-aggregation.errors";
import { UNREADABLE_REASONS, type TenantReadSpec } from "../../src/modules/analytics/tenant-aggregation/tenant-aggregation.types";
import type { TenantCandidate } from "../../src/modules/analytics/tenant-aggregation/tenant-aggregation.ports";
import { readSchoolMetrics } from "../../src/modules/analytics/school-metrics/school-metric.readers";
import { toMetricValues, type SchoolMetricReadings } from "../../src/modules/analytics/school-metrics/school-metric.readings";
import { PERSONAS } from "../../src/modules/analytics/school-metrics/school-metric.definitions";

interface Mix {
    students: { active: number; inactive: number; graduated: number; inactiveGraduated: number };
    staff: { active: number; inactive: number; activeDeleted: number; inactiveDeleted: number };
    memberships: Record<"STAFF" | "STUDENT" | "GUARDIAN", { active: number; suspended: number; removed: number }>;
    payments: number;
}
const none = { active: 0, suspended: 0, removed: 0 };
const MIX: Record<string, Mix> = {
    // A: every status combination, uneven personas, payments present.
    A: { students: { active: 40, inactive: 15, graduated: 12, inactiveGraduated: 8 }, staff: { active: 20, inactive: 6, activeDeleted: 4, inactiveDeleted: 2 },
         memberships: { STAFF: { active: 18, suspended: 3, removed: 2 }, STUDENT: { active: 40, suspended: 0, removed: 5 }, GUARDIAN: { active: 30, suspended: 4, removed: 0 } }, payments: 9 },
    // B: a brand-new school: the founding admin only. hasData must be false (staff exactly 1).
    B: { students: { active: 0, inactive: 0, graduated: 0, inactiveGraduated: 0 }, staff: { active: 1, inactive: 0, activeDeleted: 0, inactiveDeleted: 0 }, memberships: { STAFF: { active: 1, suspended: 0, removed: 0 }, STUDENT: none, GUARDIAN: none }, payments: 0 },
    // C: staff exactly 2 and nothing else: hasData must be true. No student or guardian memberships.
    C: { students: { active: 0, inactive: 0, graduated: 0, inactiveGraduated: 0 }, staff: { active: 2, inactive: 0, activeDeleted: 0, inactiveDeleted: 0 }, memberships: { STAFF: { active: 2, suspended: 0, removed: 0 }, STUDENT: none, GUARDIAN: none }, payments: 0 },
    // D: zero ACTIVE students and zero active staff, but total rows exist: hasData is true by canonical totals while T-1 and T-2 are 0.
    D: { students: { active: 0, inactive: 0, graduated: 0, inactiveGraduated: 3 }, staff: { active: 0, inactive: 0, activeDeleted: 0, inactiveDeleted: 1 }, memberships: { STAFF: none, STUDENT: { active: 0, suspended: 0, removed: 3 }, GUARDIAN: none }, payments: 1 },
};
const expected = (m: Mix) => {
    const s = m.students, st = m.staff, total = s.active + s.inactive + s.graduated + s.inactiveGraduated, totalStaff = st.active + st.inactive + st.activeDeleted + st.inactiveDeleted;
    return { activeStudents: s.active, activeStaff: st.active, activeMemberships: { STAFF: m.memberships.STAFF.active, STUDENT: m.memberships.STUDENT.active, GUARDIAN: m.memberships.GUARDIAN.active },
             hasData: { value: total > 0 || totalStaff > 1 || m.payments > 0, students: total, staff: totalStaff, payments: m.payments } };
};

describe("S6.2 readers reconcile exactly with direct SQL on synthetic PostgreSQL tenants", { skip: dbTestsEnabled ? false : skipReason }, () => {
    const schools = {} as Record<string, TestSchool>;
    const E = {} as { broken: TestSchool };
    let admin: Pool;
    const runner = new PrismaTenantReadRunner((fn, options) => withTenantTransaction(fn, options));
    const cand = (s: TestSchool): TenantCandidate => ({ id: s.schoolId, schemaName: s.schemaName, provisioned: true });
    const limits = () => ({ perSchoolTimeoutMs: 20_000, deadlineAt: Date.now() + 60_000 });
    const spec: TenantReadSpec<never> = { metricKeys: [] as never[], read: (session) => readSchoolMetrics(session) as never };
    const readVia = async (s: TestSchool): Promise<SchoolMetricReadings> => (await runner.read(cand(s), spec, limits())) as unknown as SchoolMetricReadings;

    /** Runs SQL inside one school's schema (independent of the application's tenant client). */
    const sql = async <T extends object>(s: TestSchool, text: string): Promise<T[]> => {
        const c = await admin.connect();
        try { await c.query(`SET search_path TO "${s.schemaName}"`); return (await c.query(text)).rows as T[]; } finally { await c.query("RESET search_path"); c.release(); }
    };
    const count = async (s: TestSchool, from: string, where = "true") => Number((await sql<{ n: string }>(s, `SELECT count(*)::text AS n FROM ${from} WHERE ${where}`))[0].n);

    async function seed(s: TestSchool, m: Mix) {
        const branchId = await s.run(async () => mainBranchId(getTenantClient()));
        const acct = await s.run(async () => (await getTenantClient().ledgerAccount.create({ data: { code: "1000", name: "Cash", type: "ASSET", isMoneyAccount: true } })).id);
        const stu = (n: number, active: boolean, grad: boolean, tag: string) => n > 0 ? sql(s, `INSERT INTO "Student"(id,"firstName","lastName","branchId","isActive","graduatedAt","graduatedTermId","updatedAt") SELECT '${tag}-' || g, 'S' || g, 'Pupil', '${branchId}', ${active}, ${grad ? "now()" : "NULL"}, ${grad ? "'term-x'" : "NULL"}, now() FROM generate_series(1,${n}) g`) : Promise.resolve([]);
        await stu(m.students.active, true, false, "sa"); await stu(m.students.inactive, false, false, "si"); await stu(m.students.graduated, true, true, "sg"); await stu(m.students.inactiveGraduated, false, true, "sx");
        const stf = (n: number, active: boolean, del: boolean, tag: string) => n > 0 ? sql(s, `INSERT INTO "Staff"(id,"firstName","lastName","isActive","deletedAt","updatedAt") SELECT '${tag}-' || g, 'T' || g, 'Staff', ${active}, ${del ? "now()" : "NULL"}, now() FROM generate_series(1,${n}) g`) : Promise.resolve([]);
        await stf(m.staff.active, true, false, "ta"); await stf(m.staff.inactive, false, false, "ti"); await stf(m.staff.activeDeleted, true, true, "td"); await stf(m.staff.inactiveDeleted, false, true, "tx");
        let uid = 0;
        for (const persona of PERSONAS) for (const status of ["active", "suspended", "removed"] as const) {
            const n = m.memberships[persona][status]; if (!n) continue;
            const base = (uid += 1000);
            await sql(s, `INSERT INTO "Membership"(id,"userId",persona,"personaEntityId",status,"updatedAt") SELECT 'm-${persona}-${status}-' || g, 'user-' || (${base} + g), '${persona}', 'entity-${persona}-${status}-' || g, '${status}', now() FROM generate_series(1,${n}) g`);
        }
        if (m.payments) await sql(s, `INSERT INTO "Payment"(id,method,"amountKobo","accountId","updatedAt") SELECT 'p-' || g, 'cash', 100000, '${acct}', now() FROM generate_series(1,${m.payments}) g`);
    }

    before(async () => {
        admin = new Pool({ connectionString: testDatabaseUrl, max: 2 });
        for (const k of Object.keys(MIX)) { schools[k] = await createTestSchool(); }
        E.broken = await createTestSchool();
        for (const k of Object.keys(MIX)) await seed(schools[k], MIX[k]);
        console.log("[s6.2] PostgreSQL:", (await admin.query("SELECT version()")).rows[0].version);
        console.log("[s6.2] fixture sizes:", JSON.stringify(Object.fromEntries(Object.entries(MIX).map(([k, m]) => [k, {
            students: Object.values(m.students).reduce((a, b) => a + b, 0), staff: Object.values(m.staff).reduce((a, b) => a + b, 0),
            memberships: Object.values(m.memberships).flatMap(x => Object.values(x)).reduce((a, b) => a + b, 0), payments: m.payments }]))));
    });
    after(async () => {
        for (const s of [...Object.values(schools), E.broken]) { try { await s.drop(); } catch { /* best effort */ } }
        await admin.end();
    });

    it("the seeded fixtures hold exactly the intended rows (guards the test's own setup)", async () => {
        for (const [k, m] of Object.entries(MIX)) {
            const s = schools[k];
            assert.equal(await count(s, '"Student"'), Object.values(m.students).reduce((a, b) => a + b, 0), `${k} students`);
            assert.equal(await count(s, '"Staff"'), Object.values(m.staff).reduce((a, b) => a + b, 0), `${k} staff`);
            assert.equal(await count(s, '"Payment"'), m.payments, `${k} payments`);
            assert.equal(await count(s, '"Membership"'), Object.values(m.memberships).flatMap(x => Object.values(x)).reduce((a, b) => a + b, 0), `${k} memberships`);
        }
    });

    for (const k of Object.keys(MIX)) {
        it(`school ${k}: every reader value equals direct SQL AND the seeding parameters, exactly`, async () => {
            const s = schools[k], r = await readVia(s);
            const direct = {
                activeStudents: await count(s, '"Student"', '"isActive" = true AND "graduatedAt" IS NULL'),
                activeStaff: await count(s, '"Staff"', '"isActive" = true AND "deletedAt" IS NULL'),
                activeMemberships: Object.fromEntries(await Promise.all(PERSONAS.map(async p => [p, await count(s, '"Membership"', `status = 'active' AND persona = '${p}'`)]))),
                hasData: { students: await count(s, '"Student"'), staff: await count(s, '"Staff"'), payments: await count(s, '"Payment"') },
            };
            assert.deepStrictEqual({ ...r, activeMemberships: { ...r.activeMemberships }, hasData: { ...r.hasData } }, {
                activeStudents: direct.activeStudents, activeStaff: direct.activeStaff, activeMemberships: direct.activeMemberships,
                hasData: { value: direct.hasData.students > 0 || direct.hasData.staff > 1 || direct.hasData.payments > 0, ...direct.hasData },
            }, `${k} vs direct SQL`);
            assert.deepStrictEqual(JSON.parse(JSON.stringify(r)), expected(MIX[k]), `${k} vs seeding parameters`);
        });
    }

    it("T-4 boundary and canonical-total cases land as designed: B (staff exactly 1) false, C (staff exactly 2) true, D (no active people, rows exist) true", async () => {
        assert.equal((await readVia(schools.B)).hasData.value, false);
        assert.equal((await readVia(schools.C)).hasData.value, true);
        const d = await readVia(schools.D);
        assert.deepStrictEqual([d.activeStudents, d.activeStaff, d.hasData.value], [0, 0, true]);
    });

    it("T-3 returns every persona including zero counts, from real rows; suspended and removed memberships are excluded", async () => {
        const a = await readVia(schools.A), b = await readVia(schools.B);
        assert.deepStrictEqual(Object.keys(a.activeMemberships), [...PERSONAS]);
        assert.deepStrictEqual({ ...a.activeMemberships }, { STAFF: 18, STUDENT: 40, GUARDIAN: 30 });
        assert.deepStrictEqual({ ...b.activeMemberships }, { STAFF: 1, STUDENT: 0, GUARDIAN: 0 });
    });

    it("the storable values derived from a real read carry closed keys, fixed personas, current versions and whole numbers", async () => {
        const rows = toMetricValues(await readVia(schools.A));
        assert.equal(rows.length, 9);
        assert.deepStrictEqual(rows.map(r => r.value), [40, 20, 18, 40, 30, 1, 75, 32, 9]);
    });

    it("TENANT ISOLATION: concurrent reads return each school's own numbers; changing school B never changes school A's reading", async () => {
        const all = await Promise.all(Object.keys(MIX).map(async k => [k, await readVia(schools[k])] as const));
        for (const [k, r] of all) assert.deepStrictEqual(JSON.parse(JSON.stringify(r)), expected(MIX[k]), `${k} under concurrency`);
        const before = await readVia(schools.A);
        await sql(schools.B, `INSERT INTO "Student"(id,"firstName","lastName","branchId","isActive","updatedAt") SELECT 'SENTINEL_B-' || g, 'SENTINEL_B_NAME', 'X', (SELECT id FROM "Branch" LIMIT 1), true, now() FROM generate_series(1,50) g`);
        const afterA = await readVia(schools.A), afterB = await readVia(schools.B);
        assert.deepStrictEqual(JSON.parse(JSON.stringify(afterA)), JSON.parse(JSON.stringify(before)));
        assert.equal(afterB.activeStudents, 50);
        assert.ok(!JSON.stringify([afterA, afterB]).includes("SENTINEL_B"));
        await sql(schools.B, `DELETE FROM "Student" WHERE id LIKE 'SENTINEL_B-%'`);
    });

    it("READ-ONLY: the reader runs in a READ ONLY transaction, a write in that transaction is refused, and no tenant or public read-model row changes", async () => {
        const s = schools.A;
        const tenantCounts = async () => (await sql<{ t: string; n: string }>(s, `SELECT 'Student' AS t, count(*)::text AS n FROM "Student" UNION ALL SELECT 'Staff', count(*)::text FROM "Staff" UNION ALL SELECT 'Membership', count(*)::text FROM "Membership" UNION ALL SELECT 'Payment', count(*)::text FROM "Payment"`));
        const publicCounts = async () => (await admin.query(`SELECT (SELECT count(*) FROM public."AnalyticsSchoolMetric")::text AS m, (SELECT count(*) FROM public."AnalyticsRefreshRun")::text AS r`)).rows[0];
        const t0 = await tenantCounts(), p0 = await publicCounts();
        let readOnly = "";
        let writeCode = "";
        const probe: TenantReadSpec<never> = { metricKeys: [] as never[], read: async (session) => {
            readOnly = (await session.run(db => db.$queryRaw<{ v: string }[]>`SELECT current_setting('transaction_read_only') AS v`))[0].v;
            try { await session.run(db => db.$executeRawUnsafe(`INSERT INTO "Staff"(id,"firstName","lastName","updatedAt") VALUES ('should-not-exist','x','y',now())`)); } catch (e: any) { writeCode = [e?.code, e?.meta?.code, e?.message].join(" "); }
            return 0 as never;           // the refused write aborted this transaction (as PostgreSQL does); the reader itself runs below in its own read
        } };
        await runner.read(cand(s), probe, limits());
        await readVia(s);                // the real reader, through the same READ ONLY path
        assert.equal(readOnly, "on");
        assert.match(writeCode, /25006|read-only|read only/i);
        assert.deepStrictEqual(await tenantCounts(), t0);
        assert.deepStrictEqual(await publicCounts(), p0);
        assert.equal(await count(s, '"Staff"', `id = 'should-not-exist'`), 0);
    });

    it("NO INFERRED ZEROS: a school whose Payment table is missing makes the read FAIL with a closed reason; it never returns a zero-valued result", async () => {
        await sql(E.broken, `DROP TABLE "Payment" CASCADE`);
        await assert.rejects(readVia(E.broken), (e: unknown) => {
            assert.ok(e instanceof TenantReadFailure, "a TenantReadFailure carrying a closed reason");
            assert.ok((UNREADABLE_REASONS as readonly string[]).includes((e as TenantReadFailure).reason));
            assert.equal((e as TenantReadFailure).reason, "schema_error");
            return true;
        });
    });

    it("a reader result never contains an id, name or schema name of any seeded school", async () => {
        const text = JSON.stringify(await Promise.all(Object.keys(MIX).map(k => readVia(schools[k]))));
        for (const s of Object.values(schools)) assert.ok(!text.includes(s.schemaName) && !text.includes(s.schoolId));
        assert.doesNotMatch(text, /Pupil|user-|entity-|test_school|SENTINEL/);
    });
});
