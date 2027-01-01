/* R5.2.3 / S3: P-1..P-5 on the REAL public database (disposable TEST_DATABASE_URL), each compared with an INDEPENDENT SQL query.
   - Independent = a different SQL text run through a separate pg connection (not the repository's statement, not Prisma).
   - The database is shared with other test files, so absolute counts are never assumed: snapshot parity is "repository == independent SQL
     taken before and after, and unchanged between", and fixture effects are DELTAS (retried a few times if another file wrote meanwhile).
   - Trend fixtures use createdAt in 2001, a window nothing else writes to, so those counts are exact.
   Runs only when TEST_DATABASE_URL is set. Every row created here carries the tag in its subdomain/email and is deleted in after(). */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Pool } from "pg";
import { dbTestsEnabled, skipReason, testDatabaseUrl } from "../helpers/test-database";
import { resolvePlatformPeriod } from "../../src/modules/analytics/domain/platform-period";
import type { PlatformMetricsRepository } from "../../src/modules/analytics/repositories/platform-metrics.repository";

const tag = randomBytes(4).toString("hex");
const sub = (n: string) => `pm-${tag}-${n}`;

describe("platform-owned metrics P-1..P-5 against independent SQL", { skip: dbTestsEnabled ? false : skipReason }, () => {
    let repo: PlatformMetricsRepository;
    let prisma: typeof import("../../src/infrastructure/database/prisma/prisma.client")["prisma"];
    let sql: Pool;
    const q = async <T = any>(text: string, params: unknown[] = []): Promise<T[]> => (await sql.query(text, params)).rows;
    const one = async (text: string, params: unknown[] = []) => Number((await q(text, params))[0].n);

    before(async () => {
        ({ prisma } = await import("../../src/infrastructure/database/prisma/prisma.client"));
        const { PlatformMetricsRepositoryImpl } = await import("../../src/modules/analytics/repositories/platform-metrics.repository.impl");
        repo = new PlatformMetricsRepositoryImpl({ prismaClient: prisma as never });
        sql = new Pool({ connectionString: testDatabaseUrl, max: 2 });
    });
    after(async () => {
        await prisma.userSchool.deleteMany({ where: { school: { subdomain: { startsWith: `pm-${tag}` } } } });
        await prisma.platformMember.deleteMany({ where: { user: { email: { startsWith: `pm-${tag}` } } } });
        await prisma.user.deleteMany({ where: { email: { startsWith: `pm-${tag}` } } });
        await prisma.school.deleteMany({ where: { subdomain: { startsWith: `pm-${tag}` } } });
        await sql.end();
    });

    const mkSchool = (n: string, o: { status?: string; verificationStatus?: string; deletedAt?: Date | null; provisioned?: boolean; createdAt?: Date } = {}) =>
        prisma.school.create({
            data: { name: `PM ${tag} ${n}`, subdomain: sub(n), email: `${sub(n)}@example.test`, status: o.status ?? "active", verificationStatus: o.verificationStatus ?? "unverified",
                    isActive: (o.status ?? "active") === "active", deletedAt: o.deletedAt ?? null,
                    ...(o.provisioned ? { schemaName: `pm_${tag}_${n}`, schemaProvisionedAt: new Date() } : {}), ...(o.createdAt ? { createdAt: o.createdAt } : {}) } as never,
            select: { id: true },
        });
    const mkUser = (n: string, o: { verified?: boolean; active?: boolean; createdAt?: Date } = {}) =>
        prisma.user.create({ data: { email: `${sub(n)}@example.test`, passwordHash: "x", isEmailVerified: o.verified ?? false, isActive: o.active ?? true, ...(o.createdAt ? { createdAt: o.createdAt } : {}) } as never, select: { id: true } });

    /** Independent SQL for the school snapshot: one simple COUNT per figure. */
    const sqlSchools = async () => ({
        total: await one(`SELECT count(*) AS n FROM "School" WHERE "deletedAt" IS NULL`),
        pending: await one(`SELECT count(*) AS n FROM "School" WHERE "deletedAt" IS NULL AND status = 'pending'`),
        active: await one(`SELECT count(*) AS n FROM "School" WHERE "deletedAt" IS NULL AND status = 'active'`),
        suspended: await one(`SELECT count(*) AS n FROM "School" WHERE "deletedAt" IS NULL AND status = 'suspended'`),
        deactivated: await one(`SELECT count(*) AS n FROM "School" WHERE "deletedAt" IS NULL AND status = 'deactivated'`),
        notProvisioned: await one(`SELECT count(*) AS n FROM "School" WHERE "deletedAt" IS NULL AND "schemaProvisionedAt" IS NULL`),
        unverified: await one(`SELECT count(*) AS n FROM "School" WHERE "deletedAt" IS NULL AND "verificationStatus" = 'unverified'`),
        under_review: await one(`SELECT count(*) AS n FROM "School" WHERE "deletedAt" IS NULL AND "verificationStatus" = 'under_review'`),
        verified: await one(`SELECT count(*) AS n FROM "School" WHERE "deletedAt" IS NULL AND "verificationStatus" = 'verified'`),
        rejected: await one(`SELECT count(*) AS n FROM "School" WHERE "deletedAt" IS NULL AND "verificationStatus" = 'rejected'`),
    });
    const flatSchools = (s: Awaited<ReturnType<PlatformMetricsRepository["schoolSnapshot"]>>) => ({
        total: s.total, ...s.byStatus, notProvisioned: s.notProvisioned, ...s.byVerification,
    });
    const sqlUsers = async () => ({
        total: await one(`SELECT count(*) AS n FROM "User"`),
        emailVerified: await one(`SELECT count(*) AS n FROM "User" WHERE "isEmailVerified" = true`),
        emailUnverified: await one(`SELECT count(*) AS n FROM "User" WHERE "isEmailVerified" = false`),
        active: await one(`SELECT count(*) AS n FROM "User" WHERE "isActive" = true`),
        inactive: await one(`SELECT count(*) AS n FROM "User" WHERE "isActive" = false`),
        platformMembers: await one(`SELECT count(*) AS n FROM "PlatformMember" WHERE status = 'active'`),
        linkedToSchool: await one(`SELECT count(*) AS n FROM (SELECT us."userId" FROM "UserSchool" us WHERE EXISTS (SELECT 1 FROM "School" s WHERE s.id = us."schoolId" AND s."deletedAt" IS NULL) GROUP BY us."userId") x`),
    });

    /** Compare the repository with independent SQL; retry when another test file changed the table between the two reads. */
    const parity = async <T>(api: () => Promise<T>, indep: () => Promise<T>) => {
        let last: [T, T, T] | null = null;
        for (let i = 0; i < 8; i++) {
            const before = await indep(); const got = await api(); const after = await indep();
            last = [before, got, after];
            if (JSON.stringify(before) === JSON.stringify(after)) { assert.deepEqual(got, before); return got; }
        }
        assert.fail(`the table kept changing under the test: ${JSON.stringify(last)}`);
    };

    it("P-1/P-2/P-4: the school snapshot equals independent SQL counts", async () => {
        await parity(async () => flatSchools(await repo.schoolSnapshot()), sqlSchools);
    });

    it("P-5: the identity snapshot equals independent SQL counts", async () => {
        await parity(async () => { const u = await repo.userSnapshot(); return { total: u.total, emailVerified: u.emailVerified, emailUnverified: u.emailUnverified, active: u.active, inactive: u.inactive, platformMembers: u.platformMembers, linkedToSchool: u.linkedToSchool }; }, sqlUsers);
    });

    /** Run `create`, measure the snapshot before/after, clean up, and retry if the delta is not the expected one (another file may have written). */
    const deltaOf = async <S extends Record<string, number>>(read: () => Promise<S>, create: () => Promise<void>, cleanup: () => Promise<void>, expected: Partial<Record<keyof S, number>>) => {
        let lastDelta: Record<string, number> = {};
        for (let i = 0; i < 6; i++) {
            const before = await read(); await create(); const after = await read(); await cleanup();
            lastDelta = Object.fromEntries(Object.keys(after).map(k => [k, after[k] - before[k]]));
            const ok = Object.keys(after).every(k => (lastDelta[k] === (expected[k as keyof S] ?? 0)));
            if (ok) return lastDelta;
        }
        assert.fail(`unexpected delta ${JSON.stringify(lastDelta)} vs ${JSON.stringify(expected)}`);
    };

    it("P-1/P-2 acceptance: active + pending + suspended count; a RELEASED school (deletedAt set, status deactivated) is excluded; notProvisioned counts unprovisioned rows only", async () => {
        const delta = await deltaOf(async () => flatSchools(await repo.schoolSnapshot()),
            async () => {
                await mkSchool("a", { status: "active", provisioned: true });
                await mkSchool("b", { status: "pending" });
                await mkSchool("c", { status: "deactivated", deletedAt: new Date() });                 // released
                await mkSchool("d", { status: "suspended", provisioned: true });
            },
            async () => { await prisma.school.deleteMany({ where: { subdomain: { in: ["a", "b", "c", "d"].map(sub) } } }); },
            { total: 3, active: 1, pending: 1, suspended: 1, deactivated: 0, notProvisioned: 1, unverified: 3 });
        assert.equal(delta.total, 3);
    });

    it("P-4: verification snapshot counts every non-deleted status and excludes released schools; platform-created schools are simply `verified`", async () => {
        await deltaOf(async () => flatSchools(await repo.schoolSnapshot()),
            async () => {
                await mkSchool("v1", { verificationStatus: "verified" });                              // what a platform-created school looks like
                await mkSchool("v2", { verificationStatus: "under_review" });
                await mkSchool("v3", { verificationStatus: "rejected" });
                await mkSchool("v4", { verificationStatus: "unverified" });
                await mkSchool("v5", { verificationStatus: "verified", deletedAt: new Date(), status: "deactivated" });   // released: excluded
            },
            async () => { await prisma.school.deleteMany({ where: { subdomain: { in: ["v1", "v2", "v3", "v4", "v5"].map(sub) } } }); },
            { total: 4, active: 4, verified: 1, under_review: 1, rejected: 1, unverified: 1, notProvisioned: 4 });
    });

    it("the verification buckets always sum to P-1 and the status buckets sum to P-1 (exact, from one statement)", async () => {
        const s = await repo.schoolSnapshot();
        assert.equal(Object.values(s.byVerification).reduce((a, b) => a + b, 0), s.total);
        assert.equal(Object.values(s.byStatus).reduce((a, b) => a + b, 0), s.total);
    });

    // ---- P-3: trend. 2001 is a window no other test touches, so these counts are exact. ----
    const LAGOS = "Africa/Lagos";
    const NOW = Date.parse("2026-12-20T10:00:00Z");
    describe("P-3 registrations and the UTC/Africa-Lagos boundary", () => {
        before(async () => {
            await mkSchool("t1", { createdAt: new Date("2001-11-30T22:59:59.999Z") });                   // 23:59:59.999 in Lagos: November
            await mkSchool("t2", { createdAt: new Date("2001-11-30T23:30:00.000Z") });                   // 00:30 on 1 Dec in Lagos: December
            await mkSchool("t3", { createdAt: new Date("2001-12-01T00:30:00.000Z") });                   // December
            await mkSchool("t4", { createdAt: new Date("2001-12-15T09:00:00.000Z"), status: "deactivated", deletedAt: new Date("2001-12-20T00:00:00Z") });   // released later
            await mkSchool("t5", { createdAt: new Date("2001-12-31T23:00:00.000Z") });                   // 00:00 on 1 Jan 2002 in Lagos: January
        });
        after(async () => { await prisma.school.deleteMany({ where: { subdomain: { startsWith: `pm-${tag}-t` } } }); });

        const sqlBucketCounts = async (zone: string, unit: "day" | "week" | "month", from: string, to: string) => {
            const rows = await q(
                `SELECT to_char(date_trunc($1, ("createdAt" AT TIME ZONE 'UTC') AT TIME ZONE $2), 'YYYY-MM-DD') AS k, count(*)::int AS created, count(*) FILTER (WHERE "deletedAt" IS NULL)::int AS still
                 FROM "School" WHERE (("createdAt" AT TIME ZONE 'UTC') AT TIME ZONE $2) >= $3::timestamp AND (("createdAt" AT TIME ZONE 'UTC') AT TIME ZONE $2) < $4::timestamp GROUP BY 1`, [unit, zone, from, to]);
            return new Map(rows.map(r => [r.k as string, { created: Number(r.created), stillPresent: Number(r.still) }]));
        };

        it("December in Lagos holds the 23:30Z and 00:30Z schools and the released one; the 22:59:59.999Z one is November; the 23:00Z-on-31-Dec one is January", async () => {
            const p = resolvePlatformPeriod({ from: "2001-11-01", to: "2002-02-01", granularity: "month" }, LAGOS, NOW);
            const got = await repo.schoolRegistrations(p.buckets);
            const byKey = Object.fromEntries(p.buckets.map((b, i) => [b.key, got[i]]));
            assert.deepEqual(byKey, { "2001-11": { created: 1, stillPresent: 1 }, "2001-12": { created: 3, stillPresent: 2 }, "2002-01": { created: 1, stillPresent: 1 } });
        });

        it("the same fixtures read in UTC land differently (30 Nov 23:30Z is November), proving the zone is what moves the boundary", async () => {
            const p = resolvePlatformPeriod({ from: "2001-11-01", to: "2002-02-01", granularity: "month" }, "UTC", NOW);
            const got = await repo.schoolRegistrations(p.buckets);
            assert.deepEqual(Object.fromEntries(p.buckets.map((b, i) => [b.key, got[i].created])), { "2001-11": 2, "2001-12": 3, "2002-01": 0 });
        });

        for (const zone of ["Africa/Lagos", "Pacific/Auckland", "America/New_York", "UTC"]) for (const unit of ["day", "week", "month"] as const) {
            it(`parity with independent SQL (date_trunc in ${zone}), ${unit} buckets over Nov 2001 to Feb 2002`, async () => {
                const from = "2001-11-01", to = "2002-02-01";
                const p = resolvePlatformPeriod({ from, to, granularity: unit, weekStart: "monday" }, zone, NOW);
                const got = await repo.schoolRegistrations(p.buckets);
                const expected = await sqlBucketCounts(zone, unit, from, to);
                // The independent query truncates to the START of each unit; a clipped first bucket (period starts mid-week) keys on its week start.
                p.buckets.forEach((b, i) => assert.deepEqual(got[i], expected.get(unit === "day" ? b.fromDate : unit === "month" ? `${b.key}-01` : b.key) ?? { created: 0, stillPresent: 0 }, `${zone} ${unit} ${b.key}`));
                assert.equal(got.reduce((n, g) => n + g.created, 0), [...expected.values()].reduce((n, g) => n + g.created, 0), "totals agree");
            });
        }

        it("a half-open range: an instant exactly on a bucket end belongs to the next bucket, never to both", async () => {
            const p = resolvePlatformPeriod({ from: "2001-11-30", to: "2001-12-02", granularity: "day" }, LAGOS, NOW);
            const got = await repo.schoolRegistrations(p.buckets);
            assert.deepEqual(p.buckets.map((b, i) => [b.key, got[i].created]), [["2001-11-30", 1], ["2001-12-01", 2]]);
            assert.equal(got.reduce((n, g) => n + g.created, 0), 3, "t2 (23:30Z) and t3 are in 1 Dec, t1 in 30 Nov; nothing double-counted or dropped");
        });
    });

    describe("P-5 identities: flow in the platform zone, and identity versus membership/link distinctions", () => {
        const ids: Record<string, string> = {};
        before(async () => {
            const s1 = await mkSchool("us1", { createdAt: new Date("2001-06-01T00:00:00Z"), provisioned: true });
            const s2 = await mkSchool("us2", { createdAt: new Date("2001-06-01T00:00:00Z"), provisioned: true });
            const rel = await mkSchool("usr", { createdAt: new Date("2001-06-01T00:00:00Z"), status: "deactivated", deletedAt: new Date("2001-07-01T00:00:00Z") });
            ids.s1 = s1.id; ids.s2 = s2.id; ids.rel = rel.id;
            ids.u1 = (await mkUser("ua1", { verified: true, createdAt: new Date("2001-11-30T23:30:00Z") })).id;   // December in Lagos
            ids.u2 = (await mkUser("ua2", { verified: false, createdAt: new Date("2001-11-30T22:30:00Z") })).id;   // November
            ids.u3 = (await mkUser("ua3", { verified: true, active: false, createdAt: new Date("2001-12-10T10:00:00Z") })).id;
            ids.u4 = (await mkUser("ua4", { createdAt: new Date("2001-12-11T10:00:00Z") })).id;
            await prisma.userSchool.createMany({ data: [{ userId: ids.u1, schoolId: ids.s1 }, { userId: ids.u1, schoolId: ids.s2 }, { userId: ids.u2, schoolId: ids.rel }, { userId: ids.u3, schoolId: ids.s1 }] });
            await prisma.platformMember.create({ data: { userId: ids.u4, status: "active" } as never });
        });
        after(async () => {
            await prisma.userSchool.deleteMany({ where: { school: { subdomain: { startsWith: `pm-${tag}-us` } } } });
            await prisma.platformMember.deleteMany({ where: { user: { email: { startsWith: `pm-${tag}-ua` } } } });
            await prisma.user.deleteMany({ where: { email: { startsWith: `pm-${tag}-ua` } } });
            await prisma.school.deleteMany({ where: { subdomain: { startsWith: `pm-${tag}-us` } } });
        });

        it("new identities per platform-local month equal independent SQL; the 23:30Z user is December (Lagos), the 22:30Z user November", async () => {
            const p = resolvePlatformPeriod({ from: "2001-11-01", to: "2002-01-01", granularity: "month" }, LAGOS, NOW);
            const got = await repo.newIdentities(p.buckets);
            const rows = await q(`SELECT to_char(date_trunc('month', ("createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Africa/Lagos'), 'YYYY-MM') AS k, count(*)::int AS n FROM "User"
                                  WHERE ("createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Africa/Lagos' >= '2001-11-01' AND ("createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Africa/Lagos' < '2002-01-01' GROUP BY 1`);
            const expected = new Map(rows.map(r => [r.k as string, Number(r.n)]));
            assert.deepEqual(p.buckets.map((b, i) => [b.key, got[i]]), p.buckets.map(b => [b.key, expected.get(b.key) ?? 0]));
            assert.deepEqual(p.buckets.map((b, i) => [b.key, got[i]]), [["2001-11", 1], ["2001-12", 3]]);
        });

        it("identity versus link: a user linked to two schools counts ONCE in total and ONCE in linkedToSchool; a user linked only to a released school is not linked; platform members are reported separately", async () => {
            await deltaOf(async () => { const u = await repo.userSnapshot(); return { total: u.total, emailVerified: u.emailVerified, emailUnverified: u.emailUnverified, active: u.active, inactive: u.inactive, platformMembers: u.platformMembers, linkedToSchool: u.linkedToSchool }; },
                async () => {
                    await mkUser("ub1", { verified: true });                                             // not linked
                    const ub2 = await mkUser("ub2");                                                     // linked to TWO live schools
                    await prisma.userSchool.createMany({ data: [{ userId: ub2.id, schoolId: ids.s1 }, { userId: ub2.id, schoolId: ids.s2 }] });
                    await prisma.userSchool.create({ data: { userId: ids.u4, schoolId: ids.rel } });     // u4 is a platform member linked to a RELEASED school only
                },
                async () => { await prisma.user.deleteMany({ where: { email: { startsWith: `pm-${tag}-ub` } } }); await prisma.userSchool.deleteMany({ where: { userId: ids.u4 } }); },
                { total: 2, emailVerified: 1, emailUnverified: 1, active: 2, linkedToSchool: 1 });   // ub2 counts once however many schools it is linked to; u4 (released only) adds nothing
        });

        it("the snapshot figures are consistent: verified + unverified = total, active + inactive = total, and linkedToSchool is within total", async () => {
            const u = await repo.userSnapshot();
            assert.equal(u.emailVerified + u.emailUnverified, u.total);
            assert.equal(u.active + u.inactive, u.total);
            assert.ok(u.linkedToSchool <= u.total);
            const mine = await q(`SELECT count(*)::int AS n FROM "User" WHERE email LIKE $1 AND id IN (SELECT "userId" FROM "UserSchool" us JOIN "School" s ON s.id = us."schoolId" WHERE s."deletedAt" IS NULL)`, [`pm-${tag}-ua%`]);
            assert.equal(Number(mine[0].n), 2, "u1 (two schools, counted once) and u3 are linked; u2 (released only) and u4 are not");
        });
    });

    it("an empty window returns zeros, never a missing bucket; no ranges means no query and an empty result", async () => {
        const p = resolvePlatformPeriod({ from: "1990-01-01", to: "1990-04-01", granularity: "month" }, LAGOS, NOW);
        assert.deepEqual(await repo.schoolRegistrations(p.buckets), p.buckets.map(() => ({ created: 0, stillPresent: 0 })));
        assert.deepEqual(await repo.newIdentities(p.buckets), p.buckets.map(() => 0));
        assert.deepEqual(await repo.schoolRegistrations([]), []);
        assert.deepEqual(await repo.newIdentities([]), []);
    });

    it("QUERY PLAN observations (informational; no index is added in S3): the statements run as one scan of the public tables", async () => {
        const plan = await q(`EXPLAIN SELECT count(*) FILTER (WHERE status = 'active') FROM "School" WHERE "deletedAt" IS NULL`);
        const text = plan.map(r => r["QUERY PLAN"]).join("\n");
        const rangePlan = (await q(`EXPLAIN SELECT count(*) FROM "School" WHERE "createdAt" >= '2001-12-01' AND "createdAt" < '2002-01-01'`)).map(r => r["QUERY PLAN"]).join("\n");
        const rows = await one(`SELECT count(*) AS n FROM "School"`);
        process.stdout.write(`S3_QUERY_PLAN ${JSON.stringify({ schoolRows: rows, snapshotPlan: text.split("\n")[0], createdAtRangePlan: rangePlan.split("\n")[0], note: "tiny CI table: planner choice here says nothing about production scale" })}\n`);
        assert.ok(text.length > 0);
    });
});
