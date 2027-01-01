/* R4.1.2A: the Invite recovery-state migration on a database that ALREADY holds invitations.
   Every earlier public migration is applied, legacy invites are saved (pending, accepted, accepted without a timestamp, revoked,
   expired), then ONLY the new migration. Old rows must keep everything they had; accepted ones become COMPLETED; the migration must
   stay additive; an old application binary (which does not know the new columns) must keep working against the migrated table.
   Runs only when TEST_DATABASE_URL is set (database name must contain "test"); CI makes a missing one a failure. */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { dbTestsEnabled, skipReason, testDatabaseUrl } from "../helpers/test-database";

if (process.env.CI && !dbTestsEnabled) throw new Error("CI must provide TEST_DATABASE_URL: the R4.1.2A migration test must not be skipped there");

const NEW = "20261216120000_invite_recovery_state";

describe("R4.1.2A invite recovery-state migration on a populated database", { skip: dbTestsEnabled ? false : skipReason }, () => {
    const schema = `test_inv_mig_${randomBytes(4).toString("hex")}`;
    const dir = join(process.cwd(), "prisma", "migrations");
    const all = readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort();
    const sql = (m: string) => readFileSync(join(dir, m, "migration.sql"), "utf8");
    let pool: Pool; let c: any;
    const one = async (q: string, p: unknown[] = []) => (await c.query(q, p)).rows[0];
    const col = (name: string) => one(`SELECT column_name, is_nullable, column_default, udt_name FROM information_schema.columns WHERE table_schema=$1 AND table_name='Invite' AND column_name=$2`, [schema, name]);

    const accepted = new Date("2026-03-05T09:30:00Z");
    const created  = new Date("2026-03-01T08:00:00Z");
    const future   = new Date("2099-01-01T00:00:00Z");
    const past     = new Date("2026-03-02T00:00:00Z");

    before(async () => {
        pool = new Pool({ connectionString: testDatabaseUrl, max: 1 }); c = await pool.connect();
        await c.query(`CREATE SCHEMA "${schema}"`); await c.query(`SET search_path TO "${schema}"`);
        assert.ok(all.includes(NEW), "the new migration directory must exist");
        for (const later of all.filter(m => m > NEW)) assert.doesNotMatch(sql(later), /"Invite"/, `${later} sorts after the migration under test and must not touch Invite`);
        for (const m of all.filter(m => m < NEW)) await c.query(sql(m));
        await c.query("SET session_replication_role = replica");      // seeding only: skip unrelated foreign keys
        const ins = `INSERT INTO "Invite"(id,email,token,"schoolId","sentById",accepted,"acceptedAt","revokedAt","expiresAt","createdAt")
                     VALUES ($1,$2,$3,'school-1','sender-1',$4,$5,$6,$7,$8)`;
        await c.query(ins, ["i-pending",  "a@example.test", "t1", false, null,     null,    future, created]);
        await c.query(ins, ["i-accepted", "b@example.test", "t2", true,  accepted, null,    future, created]);
        await c.query(ins, ["i-acc-nots", "c@example.test", "t3", true,  null,     null,    future, created]);   // legacy row with no acceptedAt
        await c.query(ins, ["i-revoked",  "d@example.test", "t4", false, null,     past,    future, created]);
        await c.query(ins, ["i-expired",  "e@example.test", "t5", false, null,     null,    past,   created]);
        await c.query(sql(NEW));            // stays in seeding mode (foreign keys to the unseeded sender user skipped) for the whole suite
    });
    after(async () => { c.release(); await pool.end(); const p = new Pool({ connectionString: testDatabaseUrl, max: 1 }); await p.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); await p.end(); });

    it("is additive: no drop, rename, retype, truncate or delete anywhere in the migration", () => {
        const text = sql(NEW).split("\n").filter(l => !l.trim().startsWith("--")).join("\n");
        for (const forbidden of [/\bDROP\b/i, /\bRENAME\b/i, /\bTRUNCATE\b/i, /\bDELETE\b/i, /ALTER\s+COLUMN/i, /\bTYPE\b(?!\s+"InvitePhase"\s+AS)/i])
            assert.equal(forbidden.test(text.replace(/CREATE TYPE "InvitePhase" AS ENUM/i, "")), false, `migration contains ${forbidden}`);
        assert.doesNotMatch(text, /UPDATE\s+"(?!Invite")/i, "the only table the backfill may update is Invite");
    });

    it("adds exactly the specified columns with safe defaults and the (phase, claimExpiresAt) index", async () => {
        assert.equal((await col("phase")).column_default?.startsWith("'PENDING'"), true);
        assert.equal((await col("phase")).is_nullable, "NO");
        assert.equal((await col("claimAttempts")).is_nullable, "NO");
        assert.match((await col("claimAttempts")).column_default, /^0/);
        for (const nullable of ["claimToken", "claimedAt", "claimExpiresAt", "acceptedUserId", "completedAt", "lastError"]) assert.equal((await col(nullable)).is_nullable, "YES", nullable);
        const idx = await one(`SELECT indexdef FROM pg_indexes WHERE schemaname=$1 AND indexname='Invite_phase_claimExpiresAt_idx'`, [schema]);
        assert.match(idx.indexdef, /\(phase, "claimExpiresAt"\)/);
        // the legacy columns are all still there
        for (const legacy of ["accepted", "acceptedAt", "revokedAt", "expiresAt", "token", "persona"]) assert.ok(await col(legacy), legacy);
    });

    it("legacy rows keep every value they had", async () => {
        const r = await one(`SELECT * FROM "Invite" WHERE id='i-accepted'`);
        assert.equal(r.email, "b@example.test"); assert.equal(r.token, "t2"); assert.equal(r.accepted, true);
        assert.equal(r.acceptedAt.getTime(), accepted.getTime()); assert.equal(r.revokedAt, null); assert.equal(r.expiresAt.getTime(), future.getTime());
        assert.equal(r.claimAttempts, 0); assert.equal(r.claimToken, null); assert.equal(r.acceptedUserId, null); assert.equal(r.lastError, null);
        assert.equal((await one(`SELECT count(*)::int n FROM "Invite"`)).n, 5);
    });

    it("backfill: accepted rows become COMPLETED (completedAt = acceptedAt, else createdAt); everything else stays PENDING", async () => {
        const phase = async (id: string) => (await one(`SELECT phase::text p, "completedAt" c FROM "Invite" WHERE id=$1`, [id]));
        assert.equal((await phase("i-accepted")).p, "COMPLETED");  assert.equal((await phase("i-accepted")).c.getTime(), accepted.getTime());
        assert.equal((await phase("i-acc-nots")).p, "COMPLETED");  assert.equal((await phase("i-acc-nots")).c.getTime(), created.getTime());
        for (const id of ["i-pending", "i-revoked", "i-expired"]) { assert.equal((await phase(id)).p, "PENDING", id); assert.equal((await phase(id)).c, null, id); }
        // the invariant the legacy flow keeps from now on: accepted <=> COMPLETED
        assert.equal((await one(`SELECT count(*)::int n FROM "Invite" WHERE accepted <> (phase = 'COMPLETED')`)).n, 0);
    });

    it("the backfill is idempotent and never touches an invite that is mid-acceptance", async () => {
        await c.query(`INSERT INTO "Invite"(id,email,token,"schoolId","sentById",phase,"claimToken","claimExpiresAt","expiresAt") VALUES ('i-claimed','f@example.test','t6','school-1','sender-1','CLAIMED','tok', now() + interval '1 minute', now() + interval '1 day')`);
        const stmt = sql(NEW).match(/UPDATE "Invite"[\s\S]*?;/)![0];
        const first = await c.query(stmt); const again = await c.query(stmt);
        assert.equal(again.rowCount, 0, "a second run changes nothing");
        assert.equal(first.rowCount, 0, "nothing left to backfill");
        assert.equal((await one(`SELECT phase::text p FROM "Invite" WHERE id='i-claimed'`)).p, "CLAIMED");
    });

    it("an old application binary (unaware of the new columns) still works against the migrated table", async () => {
        // what the legacy flow wrote before this change: insert without the new columns, claim by flipping `accepted`, unclaim back
        await c.query(`INSERT INTO "Invite"(id,email,token,"schoolId","sentById","expiresAt") VALUES ('i-old-binary','g@example.test','t7','school-1','sender-1', now() + interval '1 day')`);
        assert.equal((await one(`SELECT phase::text p, "claimAttempts" n FROM "Invite" WHERE id='i-old-binary'`)).p, "PENDING");
        await c.query(`UPDATE "Invite" SET accepted=true, "acceptedAt"=now() WHERE id='i-old-binary' AND accepted=false`);
        await c.query(`UPDATE "Invite" SET accepted=false, "acceptedAt"=NULL WHERE id='i-old-binary' AND accepted=true`);
        assert.equal((await one(`SELECT accepted FROM "Invite" WHERE id='i-old-binary'`)).accepted, false);
    });

    it("the CHECK constraints reject impossible states", async () => {
        const probe = async (q: string, expectRejected: boolean) => {
            await c.query("BEGIN");
            try {
                if (expectRejected) await assert.rejects(() => c.query(q), /violates check constraint/);
                else await c.query(q);
            } finally { await c.query("ROLLBACK"); }
        };
        await probe(`UPDATE "Invite" SET phase='CLAIMED' WHERE id='i-pending'`, true);                                             // claimed without an owner token or lease
        await probe(`UPDATE "Invite" SET phase='USER_READY', "claimToken"='t', "claimExpiresAt"=now() WHERE id='i-pending'`, true);  // USER_READY without a user
        await probe(`UPDATE "Invite" SET "acceptedUserId"='u1' WHERE id='i-pending'`, true);                                         // a user recorded while still PENDING
        await probe(`UPDATE "Invite" SET phase='CLAIMED', "claimToken"='t', "claimExpiresAt"=now(), "acceptedUserId"='u1' WHERE id='i-pending'`, true); // CLAIMED never names a user
        await probe(`UPDATE "Invite" SET phase='USER_READY', "claimToken"='t', "claimExpiresAt"=now(), "acceptedUserId"='u1' WHERE id='i-pending'`, false);  // the legal shape is accepted
    });
});
