/* The timezone-history migration and its audit-log backfill, run for real on PostgreSQL against edge-case schools.
   Uses a throwaway schema holding only the two tables the backfill reads (School, AuditLog), so it never touches real data.
   Runs only when TEST_DATABASE_URL is set. This proves the SQL and its rules; it does NOT replace running the migration on a
   copy of real data in staging (real audit logs will have shapes this file does not). */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { Pool, PoolClient } from "pg";
import { randomBytes } from "crypto";
import { readFileSync } from "fs";
import { join } from "path";
import { dbTestsEnabled, skipReason, testDatabaseUrl } from "../helpers/test-database";

const MIGRATION = join(process.cwd(), "prisma", "migrations", "20261121100000_school_timezone_history", "migration.sql");

describe("school timezone history migration (real PostgreSQL)", { skip: dbTestsEnabled ? false : skipReason }, () => {
    const schema = `tzh_test_${randomBytes(4).toString("hex")}`;
    let pool: Pool, client: PoolClient;
    const rows = async (schoolId: string) => (await client.query(
        `SELECT timezone, "effectiveFrom"::text AS "from", "effectiveTo"::text AS "to", "changedById" FROM "SchoolTimezoneHistory" WHERE "schoolId" = $1 ORDER BY "effectiveFrom"`, [schoolId])).rows;

    before(async () => {
        assert.match(decodeURIComponent(new URL(testDatabaseUrl!).pathname), /test/i, "refusing to run outside a test database");
        pool = new Pool({ connectionString: testDatabaseUrl, max: 1 });
        client = await pool.connect();
        await client.query(`CREATE SCHEMA "${schema}"`);
        await client.query(`SET search_path TO "${schema}"`);
        await client.query(`CREATE TABLE "School" (id text PRIMARY KEY, timezone text NOT NULL, "createdAt" timestamp(3) NOT NULL)`);
        await client.query(`CREATE TABLE "AuditLog" (id text PRIMARY KEY, "schoolId" text, "userId" text, action text NOT NULL, "oldValue" jsonb, "newValue" jsonb, "createdAt" timestamp(3) NOT NULL)`);
        await client.query(`INSERT INTO "School"(id, timezone, "createdAt") VALUES
            ('s1','Africa/Lagos','2026-01-01'),            -- never changed, no audit rows at all
            ('s2','America/New_York','2026-01-01'),        -- one logged change
            ('s3','Pacific/Auckland','2026-01-01'),        -- two logged changes
            ('s4','Pacific/Auckland','2026-01-01'),        -- changed before audit logging existed (nothing logged)
            ('s5','Europe/London','2026-01-01'),           -- a log entry with no old value
            ('s6','Europe/London','2026-03-01'),           -- a log entry dated before the school existed
            ('s7','Africa/Lagos','2026-01-01'),            -- audit rows about other fields only
            ('s8','Europe/London','2026-01-01'),           -- the school's current zone disagrees with the last logged change
            ('s9','Asia/Tokyo','2026-01-01'),              -- REGRESSION 1: first of several logged changes has no old zone
            ('s10','Asia/Tokyo','2026-01-01'),             -- REGRESSION 2: discontinuous chain (London is followed by a change from Paris)
            ('s11','Asia/Tokyo','2026-01-01'),             -- an old zone that is blank text is unusable, not a zone
            ('s12','Asia/Tokyo','2026-01-01'),             -- two changes logged at the same instant: their order cannot be proven
            ('s13','Asia/Tokyo','2026-01-01')              -- a complete, continuous chain of three changes (must still be trusted)
        `);
        await client.query(`INSERT INTO "AuditLog"(id,"schoolId","userId",action,"oldValue","newValue","createdAt") VALUES
            ('a1','s2','u1','school.updated','{"timezone":"Africa/Lagos"}','{"timezone":"America/New_York"}','2026-06-01 10:00:00'),
            ('a2','s3','u1','school.updated','{"timezone":"Africa/Lagos"}','{"timezone":"Europe/London"}','2026-03-01 09:00:00'),
            ('a3','s3','u2','school.updated','{"timezone":"Europe/London"}','{"timezone":"Pacific/Auckland"}','2026-08-01 09:00:00'),
            ('a4','s5','u1','school.updated',NULL,'{"timezone":"Europe/London"}','2026-05-01 09:00:00'),
            ('a5','s6','u1','school.updated','{"timezone":"Africa/Lagos"}','{"timezone":"Europe/London"}','2026-02-01 09:00:00'),
            ('a6','s7','u1','school.updated','{"name":"x"}','{"name":"y"}','2026-05-01 09:00:00'),
            ('a7','s1','u1','school.updated','{"name":"a"}','{"name":"b"}','2026-05-01 09:00:00'),
            ('a8','s8','u1','school.updated','{"timezone":"Africa/Lagos"}','{"timezone":"Asia/Tokyo"}','2026-04-01 09:00:00'),
            ('a9','s9','u1','school.updated',NULL,'{"timezone":"Europe/London"}','2026-03-01 09:00:00'),
            ('a10','s9','u2','school.updated','{"timezone":"Europe/London"}','{"timezone":"Asia/Tokyo"}','2026-07-01 09:00:00'),
            ('a11','s10','u1','school.updated','{"timezone":"Africa/Lagos"}','{"timezone":"Europe/London"}','2026-03-01 09:00:00'),
            ('a12','s10','u2','school.updated','{"timezone":"Europe/Paris"}','{"timezone":"Asia/Tokyo"}','2026-07-01 09:00:00'),
            ('a13','s11','u1','school.updated','{"timezone":""}','{"timezone":"Europe/London"}','2026-03-01 09:00:00'),
            ('a14','s11','u2','school.updated','{"timezone":"Europe/London"}','{"timezone":"Asia/Tokyo"}','2026-07-01 09:00:00'),
            ('a15','s12','u1','school.updated','{"timezone":"Africa/Lagos"}','{"timezone":"Europe/London"}','2026-03-01 09:00:00'),
            ('a16','s12','u2','school.updated','{"timezone":"Europe/London"}','{"timezone":"Asia/Tokyo"}','2026-03-01 09:00:00'),
            ('a17','s13','u1','school.updated','{"timezone":"Africa/Lagos"}','{"timezone":"Europe/London"}','2026-03-01 09:00:00'),
            ('a18','s13','u2','school.updated','{"timezone":"Europe/London"}','{"timezone":"America/New_York"}','2026-05-01 09:00:00'),
            ('a19','s13','u3','school.updated','{"timezone":"America/New_York"}','{"timezone":"Asia/Tokyo"}','2026-08-01 09:00:00')
        `);
        await client.query(readFileSync(MIGRATION, "utf8"));
    });
    after(async () => {
        await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        client.release(); await pool.end();
    });

    it("a school that never changed zone gets one open row from its creation (no change records needed)", async () => {
        assert.deepEqual(await rows("s1"), [{ timezone: "Africa/Lagos", from: "2026-01-01 00:00:00", to: null, changedById: null }]);
        assert.deepEqual(await rows("s7"), [{ timezone: "Africa/Lagos", from: "2026-01-01 00:00:00", to: null, changedById: null }]);   // other fields changed, not the zone
    });

    it("one logged change: the zone before it applies until the change, the new zone after", async () => {
        assert.deepEqual(await rows("s2"), [
            { timezone: "Africa/Lagos", from: "2026-01-01 00:00:00", to: "2026-06-01 10:00:00", changedById: null },
            { timezone: "America/New_York", from: "2026-06-01 10:00:00", to: null, changedById: "u1" },
        ]);
    });

    it("two logged changes reconstruct three periods that tile time with no gap", async () => {
        const r = await rows("s3");
        assert.deepEqual(r.map(x => x.timezone), ["Africa/Lagos", "Europe/London", "Pacific/Auckland"]);
        assert.equal(r[0].to, r[1].from);
        assert.equal(r[1].to, r[2].from);
        assert.equal(r[2].to, null);
    });

    it("a change made before audit logging existed cannot be recovered: the current zone applies from creation", async () => {
        assert.deepEqual(await rows("s4"), [{ timezone: "Pacific/Auckland", from: "2026-01-01 00:00:00", to: null, changedById: null }]);
    });

    it("a single logged change with no old value cannot be proven: the current zone applies from creation", async () => {
        assert.deepEqual(await rows("s5"), [{ timezone: "Europe/London", from: "2026-01-01 00:00:00", to: null, changedById: null }]);
    });

    const currentZoneFromCreation = { timezone: "Asia/Tokyo", from: "2026-01-01 00:00:00", to: null, changedById: null };

    it("REGRESSION 1: the first of several logged changes has no old zone -> the whole chain fails closed (no false London start, no invented Lagos)", async () => {
        // Chain: ? -> London (03-01), London -> Tokyo (07-01); school is Tokyo. The first zone is unknown, so no history may be reconstructed.
        assert.deepEqual(await rows("s9"), [currentZoneFromCreation]);
    });

    it("REGRESSION 2: a discontinuous chain (a change's old zone differs from the previous change's new zone) fails closed for the whole school", async () => {
        // Chain: Lagos -> London (03-01), then Paris -> Tokyo (07-01). Where was the school between? Unknown, so do not trust any of it.
        assert.deepEqual(await rows("s10"), [currentZoneFromCreation]);
    });

    it("a blank old zone is unusable and fails the chain closed", async () => {
        assert.deepEqual(await rows("s11"), [currentZoneFromCreation]);
    });

    it("two changes logged at the same instant cannot be ordered, so the chain fails closed (no change is silently dropped)", async () => {
        assert.deepEqual(await rows("s12"), [currentZoneFromCreation]);
    });

    it("a complete, continuous chain whose last zone equals School.timezone IS still reconstructed in full", async () => {
        const r = await rows("s13");
        assert.deepEqual(r.map(x => x.timezone), ["Africa/Lagos", "Europe/London", "America/New_York", "Asia/Tokyo"]);
        assert.deepEqual(r.map(x => x.changedById), [null, "u1", "u2", "u3"]);
        assert.equal(r[0].to, r[1].from); assert.equal(r[1].to, r[2].from); assert.equal(r[2].to, r[3].from); assert.equal(r[3].to, null);
    });

    it("an audit trail that disagrees with the school's current zone is not trusted (current zone from creation)", async () => {
        assert.deepEqual(await rows("s6"), [{ timezone: "Europe/London", from: "2026-03-01 00:00:00", to: null, changedById: null }]);   // entry predates the school
        assert.deepEqual(await rows("s8"), [{ timezone: "Europe/London", from: "2026-01-01 00:00:00", to: null, changedById: null }]);   // log says Tokyo, school says London
    });

    it("every school ends with exactly one open row whose zone equals School.timezone", async () => {
        const bad = await client.query(`
            SELECT s.id FROM "School" s
            WHERE (SELECT count(*) FROM "SchoolTimezoneHistory" h WHERE h."schoolId" = s.id AND h."effectiveTo" IS NULL) <> 1
               OR (SELECT h.timezone FROM "SchoolTimezoneHistory" h WHERE h."schoolId" = s.id AND h."effectiveTo" IS NULL) <> s.timezone`);
        assert.deepEqual(bad.rows, []);
    });

    it("the migration leaves no temporary tables behind", async () => {
        const t = await client.query(`SELECT count(*)::int AS n FROM pg_tables WHERE tablename LIKE '\\_tzh\\_%'`);
        assert.equal(t.rows[0].n, 0);
    });

    it("one row per school and start instant is enforced by the database", async () => {
        await assert.rejects(client.query(`INSERT INTO "SchoolTimezoneHistory"(id,"schoolId",timezone,"effectiveFrom") VALUES ('dup','s1','Africa/Lagos','2026-01-01')`), /duplicate key|unique/i);
    });
});
