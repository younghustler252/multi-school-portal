/* R5.2 S6.1: read-model persistence against a disposable PostgreSQL (runs only when TEST_DATABASE_URL is set; helper refuses non-test databases).
   Two parts:
   1. The REAL public schema after `prisma migrate deploy`: the objects exist, nothing was created outside public, tenant schemas are untouched.
   2. The migration and rollback SQL applied to an ISOLATED SCRATCH SCHEMA with a stub School table and Persona enum, so constraint, cascade,
      rollback and re-apply behaviour can be exercised without locking or modifying the real tables. The scratch schema is dropped afterwards.
   CORRECTNESS ONLY: no performance claim (that is S6.6). Plan checks use enable_seqscan=off to show an index is USABLE for the lookup. */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Pool, type PoolClient } from "pg";
import { dbTestsEnabled, skipReason, testDatabaseUrl } from "../helpers/test-database";

const MIGRATION = "20261229120000_analytics_read_model_persistence";
const API = join(__dirname, "../..");
const UP = readFileSync(join(API, `prisma/migrations/${MIGRATION}/migration.sql`), "utf8");
const DOWN = readFileSync(join(API, `prisma/rollbacks/${MIGRATION}.down.sql`), "utf8");
const SCRATCH = "s6_1_scratch";
const TABLES = ["AnalyticsSchoolMetric", "AnalyticsRefreshRun"];
const TYPES = ["AnalyticsMetricRowStatus", "AnalyticsFailureReason", "AnalyticsRunTrigger", "AnalyticsRunOutcome"];

describe("S6.1 read-model persistence (database)", { skip: dbTestsEnabled ? false : skipReason }, () => {
    let pool: Pool;
    before(() => { pool = new Pool({ connectionString: testDatabaseUrl, max: 2 }); });
    after(async () => { await pool.query(`DROP SCHEMA IF EXISTS ${SCRATCH} CASCADE`); await pool.end(); });

    describe("real public schema after migrate deploy", () => {
        it("both tables and all four enums exist in public, and the migration is recorded as applied", async () => {
            const t = await pool.query(`SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_name = ANY($1)`, [TABLES]);
            assert.deepEqual(t.rows.map(r => r.table_name).sort(), [...TABLES].sort());
            const e = await pool.query(`SELECT t.typname FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname='public' AND t.typname = ANY($1)`, [TYPES]);
            assert.deepEqual(e.rows.map(r => r.typname).sort(), [...TYPES].sort());
            const m = await pool.query(`SELECT finished_at IS NOT NULL AS done, rolled_back_at FROM _prisma_migrations WHERE migration_name=$1`, [MIGRATION]);
            assert.equal(m.rows.length, 1); assert.equal(m.rows[0].done, true); assert.equal(m.rows[0].rolled_back_at, null);
        });
        it("the declared constraints and indexes exist with the documented names", async () => {
            const c = await pool.query(`SELECT conname FROM pg_constraint WHERE conrelid IN ('public."AnalyticsSchoolMetric"'::regclass,'public."AnalyticsRefreshRun"'::regclass)`);
            const names = c.rows.map(r => r.conname);
            for (const n of ["AnalyticsSchoolMetric_pkey", "AnalyticsSchoolMetric_schoolId_fkey", "AnalyticsSchoolMetric_refreshRunId_fkey", "AnalyticsSchoolMetric_key_format_chk", "AnalyticsSchoolMetric_version_chk", "AnalyticsSchoolMetric_value_chk", "AnalyticsSchoolMetric_value_asof_chk", "AnalyticsSchoolMetric_status_chk", "AnalyticsRefreshRun_pkey", "AnalyticsRefreshRun_version_chk", "AnalyticsRefreshRun_finished_outcome_chk", "AnalyticsRefreshRun_counts_chk", "AnalyticsRefreshRun_unreadable_sum_chk", "AnalyticsRefreshRun_partition_chk", "AnalyticsRefreshRun_complete_coverage_chk"]) assert.ok(names.includes(n), n);
            const i = await pool.query(`SELECT indexname FROM pg_indexes WHERE schemaname='public' AND tablename IN ('AnalyticsSchoolMetric','AnalyticsRefreshRun')`);
            for (const n of ["AnalyticsSchoolMetric_current_nopersona_key", "AnalyticsSchoolMetric_current_persona_key", "AnalyticsSchoolMetric_schoolId_idx", "AnalyticsSchoolMetric_definitionVersion_metricKey_idx", "AnalyticsSchoolMetric_refreshRunId_idx", "AnalyticsRefreshRun_startedAt_idx"]) assert.ok(i.rows.some(r => r.indexname === n), n);
        });
        it("nothing was created outside public: no Analytics table or enum in any tenant or other schema", async () => {
            const t = await pool.query(`SELECT table_schema, table_name FROM information_schema.tables WHERE table_name LIKE 'Analytics%' AND table_schema <> 'public' AND table_schema <> $1`, [SCRATCH]);
            assert.deepEqual(t.rows, []);
            const e = await pool.query(`SELECT n.nspname FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace WHERE t.typname LIKE 'Analytics%' AND n.nspname NOT IN ('public', $1)`, [SCRATCH]);
            assert.deepEqual(e.rows, []);
        });
        it("the only foreign keys of the new tables point at School and at the run table", async () => {
            const r = await pool.query(`SELECT DISTINCT confrelid::regclass::text AS ref FROM pg_constraint WHERE contype='f' AND conrelid IN ('public."AnalyticsSchoolMetric"'::regclass,'public."AnalyticsRefreshRun"'::regclass)`);
            assert.deepEqual(r.rows.map(x => x.ref).sort(), ['"AnalyticsRefreshRun"', '"School"']);
        });
    });

    describe("migration and rollback SQL in an isolated scratch schema", () => {
        let c: PoolClient;
        const objects = async () => {
            const t = await c.query(`SELECT relname FROM pg_class r JOIN pg_namespace n ON n.oid=r.relnamespace WHERE n.nspname=$1 AND r.relname LIKE 'Analytics%'`, [SCRATCH]);
            const e = await c.query(`SELECT typname FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname=$1 AND t.typname LIKE 'Analytics%' AND t.typtype='e'`, [SCRATCH]);
            return { relations: t.rows.map(r => r.relname), enums: e.rows.map(r => r.typname) };
        };
        const rejects = async (sql: string, params: unknown[], code: string, label: string) => {
            // Autocommit: a rejected statement leaves nothing behind and does not poison the session.
            let err: any = null;
            try { await c.query(sql, params); } catch (e) { err = e; }
            assert.ok(err, `${label}: expected SQLSTATE ${code} but the statement succeeded`);
            assert.equal(err.code, code, `${label}: ${err.message}`);
        };
        before(async () => {
            c = await pool.connect();
            await c.query(`DROP SCHEMA IF EXISTS ${SCRATCH} CASCADE`);
            await c.query(`CREATE SCHEMA ${SCRATCH}`);
            await c.query(`SET search_path = ${SCRATCH}`);
            await c.query(`CREATE TYPE "Persona" AS ENUM ('STAFF','STUDENT','GUARDIAN'); CREATE TABLE "School" (id TEXT PRIMARY KEY)`);
        });
        after(async () => { await c.query("RESET search_path"); c.release(); });

        it("up creates exactly the two tables and four enums in the scratch schema", async () => {
            await c.query(UP);
            const o = await objects();
            for (const t of TABLES) assert.ok(o.relations.includes(t), t);
            assert.deepEqual(o.enums.sort(), [...TYPES].sort());
        });

        it("rollback removes every object the migration created, and leaves School and Persona alone", async () => {
            await c.query(DOWN);
            const o = await objects();
            assert.deepEqual(o.relations, [], "no Analytics table, index or sequence remains");
            assert.deepEqual(o.enums, []);
            const keep = await c.query(`SELECT 1 FROM "School" LIMIT 1`); assert.equal(keep.rowCount, 0);
            await c.query(`SELECT 'STAFF'::"Persona"`);
        });

        it("the migration re-applies after a rollback (reversible) and the rollback can run again", async () => {
            await c.query(UP); assert.equal((await objects()).enums.length, 4);
            await c.query(DOWN); await c.query(UP);
            assert.deepEqual((await objects()).enums.sort(), [...TYPES].sort());
        });

        const NOW = "2026-12-29T10:00:00Z";
        const ins = (over: Record<string, unknown> = {}) => {
            const r = { id: "m" + Math.random().toString(36).slice(2), schoolId: "s1", metricKey: "active_students", persona: null, definitionVersion: 1, value: 10, asOf: NOW, status: "ok", lastFailureReason: null, ...over };
            return [`INSERT INTO "AnalyticsSchoolMetric" (id,"schoolId","metricKey",persona,"definitionVersion",value,"asOf",status,"lastFailureReason","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,now())`,
                [r.id, r.schoolId, r.metricKey, r.persona, r.definitionVersion, r.value, r.asOf, r.status, r.lastFailureReason]] as const;
        };

        describe("constraints on AnalyticsSchoolMetric", () => {
            before(async () => { await c.query(`INSERT INTO "School" (id) VALUES ('s1'),('s2')`); });
            it("accepts a normal row, a boolean-as-0/1 row, a persona row and a failed row that never succeeded", async () => {
                await c.query(...ins());
                await c.query(...ins({ metricKey: "has_data", value: 1 }));
                await c.query(...ins({ metricKey: "active_members", persona: "STAFF" }));
                await c.query(...ins({ metricKey: "active_staff", value: null, asOf: null, status: "last_attempt_failed", lastFailureReason: "timeout" }));
            });
            it("one current value per school x metric x version: duplicates rejected with and without a persona", async () => {
                await rejects(...ins(), "23505", "duplicate no-persona row");
                await rejects(...ins({ metricKey: "active_members", persona: "STAFF" }), "23505", "duplicate persona row");
                await c.query(...ins({ definitionVersion: 2 }));                                   // a new definition version is a separate row
                await c.query(...ins({ metricKey: "active_members", persona: "STUDENT" }));        // other persona is a separate row
                await c.query(...ins({ schoolId: "s2" }));                                         // other school too
            });
            it("rejects values that are not non-negative integers, a value without its asOf (and vice versa), and an ok row without a value", async () => {
                await rejects(...ins({ metricKey: "k_neg", value: -1 }), "23514", "negative value");
                await rejects(...ins({ metricKey: "k_noasof", asOf: null }), "23514", "value without asOf");
                await rejects(...ins({ metricKey: "k_noval", value: null }), "23514", "asOf without value");
                await rejects(...ins({ metricKey: "k_okn", value: null, asOf: null }), "23514", "ok row without value");
            });
            it("rejects a failed row without a reason, and an ok row that carries a reason", async () => {
                await rejects(...ins({ metricKey: "k_f1", status: "last_attempt_failed", lastFailureReason: null }), "23514", "failed without reason");
                await rejects(...ins({ metricKey: "k_f2", lastFailureReason: "timeout" }), "23514", "ok with reason");
            });
            it("accepts a failed row that keeps the last good value (stale-but-failed)", async () => { await c.query(...ins({ metricKey: "k_stale", status: "last_attempt_failed", lastFailureReason: "pool_capacity" })); });
            it("rejects metric keys that are not registry-style identifiers (no ids, schema names, spaces, uppercase)", async () => {
                for (const k of ["", "Active", "1abc", "a-b", "a b", "x".repeat(65), "school_" + "é"]) await rejects(...ins({ metricKey: k }), "23514", `key ${JSON.stringify(k)}`);
            });
            it("rejects definition versions below 1, unknown reasons (closed vocabulary), unknown personas and unknown schools", async () => {
                await rejects(...ins({ metricKey: "k_v0", definitionVersion: 0 }), "23514", "version 0");
                await rejects(...ins({ metricKey: "k_r", status: "last_attempt_failed", lastFailureReason: "changed_during_request" }), "22P02", "reason outside the stored vocabulary");
                await rejects(...ins({ metricKey: "k_r2", status: "last_attempt_failed", lastFailureReason: "ERROR: relation tenant_x.\"Student\" does not exist" }), "22P02", "raw database error text");
                await rejects(...ins({ metricKey: "k_p", persona: "ADMIN" }), "22P02", "persona");
                await rejects(...ins({ schoolId: "nope", metricKey: "k_s" }), "23503", "unknown school");
            });
            it("deleting a school removes its aggregate rows (FK cascade)", async () => {
                await c.query(`DELETE FROM "School" WHERE id='s2'`);
                assert.equal((await c.query(`SELECT 1 FROM "AnalyticsSchoolMetric" WHERE "schoolId"='s2'`)).rowCount, 0);
            });
            it("the conditional upsert S6.3 will use works on both partial unique indexes: a newer asOf replaces, an older one does not", async () => {
                const up = (persona: string | null, value: number, asOf: string) => c.query(
                    `INSERT INTO "AnalyticsSchoolMetric" (id,"schoolId","metricKey",persona,"definitionVersion",value,"asOf","updatedAt") VALUES (gen_random_uuid()::text,'s1','upsert_probe',$1,1,$2,$3,now())
                     ON CONFLICT ("schoolId","metricKey","definitionVersion"${persona === null ? "" : ",persona"}) WHERE persona ${persona === null ? "IS NULL" : "IS NOT NULL"}
                     DO UPDATE SET value=EXCLUDED.value, "asOf"=EXCLUDED."asOf", "updatedAt"=now() WHERE "AnalyticsSchoolMetric"."asOf" < EXCLUDED."asOf"`, [persona, value, asOf]);
                for (const p of [null, "GUARDIAN"]) {
                    await up(p, 5, "2026-12-29T10:00:00Z"); await up(p, 9, "2026-12-29T10:15:00Z"); await up(p, 1, "2026-12-29T09:00:00Z");
                    const r = await c.query(`SELECT value, count(*) OVER () AS n FROM "AnalyticsSchoolMetric" WHERE "metricKey"='upsert_probe' AND persona IS NOT DISTINCT FROM $1`, [p]);
                    assert.deepEqual([r.rows[0].value, Number(r.rows[0].n)], [9, 1], `persona ${p}`);
                }
            });
        });

        describe("AnalyticsRefreshRun constraints and retention link", () => {
            const run = (o: Record<string, unknown> = {}) => {
                const r = { id: "r" + Math.random().toString(36).slice(2), definitionVersion: 1, trigger: "schedule", startedAt: NOW, finishedAt: null, outcome: null, candidate: 0, read: 0, np: 0, unr: 0, t: 0, pc: 0, se: 0, cc: 0, uk: 0, ...o };
                return [`INSERT INTO "AnalyticsRefreshRun" (id,"definitionVersion",trigger,"startedAt","finishedAt",outcome,"candidateSchools","readSchools","notProvisionedSchools","unreadableSchools","unreadableTimeout","unreadablePoolCapacity","unreadableSchemaError","unreadableConnection","unreadableUnknown") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
                    [r.id, r.definitionVersion, r.trigger, r.startedAt, r.finishedAt, r.outcome, r.candidate, r.read, r.np, r.unr, r.t, r.pc, r.se, r.cc, r.uk]] as const;
            };
            it("accepts a running run and a finished partial run whose counts add up", async () => {
                await c.query(...run());
                await c.query(...run({ finishedAt: "2026-12-29T10:05:00Z", outcome: "partial", candidate: 120, read: 110, np: 2, unr: 8, t: 3, pc: 2, se: 1, cc: 1, uk: 1 }));
            });
            it("rejects: finished without outcome (and the reverse), negative counts, unreadable not equal to the reason sum, partition above candidates", async () => {
                await rejects(...run({ finishedAt: NOW }), "23514", "finishedAt without outcome");
                await rejects(...run({ outcome: "complete" }), "23514", "outcome without finishedAt");
                await rejects(...run({ candidate: -1 }), "23514", "negative count");
                await rejects(...run({ candidate: 10, unr: 3, t: 1 }), "23514", "unreadable != sum of reasons");
                await rejects(...run({ candidate: 10, read: 8, np: 2, unr: 1, t: 1 }), "23514", "partition above candidate");
                await rejects(...run({ trigger: "api" }), "22P02", "trigger vocabulary");
                await rejects(...run({ definitionVersion: 0 }), "23514", "version 0");
            });
            it("a complete run must account for every candidate: equality accepted; a missing candidate, and over-counting, rejected", async () => {
                const done = { finishedAt: "2026-12-29T10:05:00Z", outcome: "complete" };
                await c.query(...run({ ...done, candidate: 120, read: 118, np: 1, unr: 1, t: 1 }));                     // 118 + 1 + 1 = 120
                await c.query(...run({ ...done, candidate: 0 }));                                                       // empty population
                await rejects(...run({ ...done, candidate: 120, read: 118, np: 1, unr: 0 }), "23514", "complete with one candidate unaccounted for");
                await rejects(...run({ ...done, candidate: 120, read: 100 }), "23514", "complete with 20 candidates unaccounted for");
                await rejects(...run({ ...done, candidate: 120, read: 121 }), "23514", "complete with more than the candidates");
            });
            it("partial and aborted runs may leave candidates unprocessed (<= still holds), but may not exceed the candidates", async () => {
                for (const outcome of ["partial", "aborted"]) {
                    const fin = { finishedAt: "2026-12-29T10:05:00Z", outcome };
                    await c.query(...run({ ...fin, candidate: 120, read: 40, np: 2, unr: 3, t: 3 }));                   // 45 of 120 processed
                    await c.query(...run({ ...fin, candidate: 120 }));                                                  // nothing processed
                    await c.query(...run({ ...fin, candidate: 120, read: 120 }));                                       // all processed is also valid
                    await rejects(...run({ ...fin, candidate: 120, read: 121 }), "23514", `${outcome} above candidates`);
                }
            });
            it("a running run (no outcome) is not subject to the equality check", async () => { await c.query(...run({ candidate: 120, read: 10 })); });
            it("purging a run keeps the current metric rows and clears only their run pointer (30-day retention cannot delete current values)", async () => {
                await c.query(`INSERT INTO "AnalyticsRefreshRun" (id,"definitionVersion",trigger,"startedAt") VALUES ('old-run',1,'schedule', now() - interval '40 days')`);
                await c.query(`INSERT INTO "AnalyticsSchoolMetric" (id,"schoolId","metricKey","definitionVersion",value,"asOf","refreshRunId","updatedAt") VALUES ('linked','s1','linked_probe',1,3,$1,'old-run',now())`, [NOW]);
                await c.query(`DELETE FROM "AnalyticsRefreshRun" WHERE "startedAt" < now() - interval '30 days'`);
                const r = await c.query(`SELECT value, "refreshRunId" FROM "AnalyticsSchoolMetric" WHERE id='linked'`);
                assert.deepEqual([r.rows[0].value, r.rows[0].refreshRunId], [3, null]);
            });
        });

        describe("indexes are usable for the approved lookup and upsert patterns (plan shape only, seqscan disabled)", () => {
            const plan = async (sql: string, params: unknown[] = []) => {
                await c.query("SET enable_seqscan = off");
                try { return JSON.stringify((await c.query(`EXPLAIN (FORMAT JSON) ${sql}`, params)).rows[0]["QUERY PLAN"]); } finally { await c.query("RESET enable_seqscan"); }
            };
            before(async () => {
                await c.query(`INSERT INTO "School" SELECT 'bulk-' || g FROM generate_series(1,200) g`);
                await c.query(`INSERT INTO "AnalyticsSchoolMetric" (id,"schoolId","metricKey",persona,"definitionVersion",value,"asOf","updatedAt")
                    SELECT gen_random_uuid()::text, 'bulk-' || s, k, NULL, 1, s, now(), now() FROM generate_series(1,200) s, unnest(ARRAY['active_students','active_staff','has_data']) k`);
                await c.query(`INSERT INTO "AnalyticsSchoolMetric" (id,"schoolId","metricKey",persona,"definitionVersion",value,"asOf","updatedAt")
                    SELECT gen_random_uuid()::text, 'bulk-' || s, 'active_members', p::"Persona", 1, s, now(), now() FROM generate_series(1,200) s, unnest(ARRAY['STAFF','STUDENT','GUARDIAN']) p`);
                await c.query(`ANALYZE "AnalyticsSchoolMetric"`);
            });
            it("single-row lookup by school x metric x version uses the no-persona unique index", async () => {
                assert.match(await plan(`SELECT * FROM "AnalyticsSchoolMetric" WHERE "schoolId"='bulk-7' AND "metricKey"='active_students' AND "definitionVersion"=1 AND persona IS NULL`), /AnalyticsSchoolMetric_current_nopersona_key/);
            });
            it("single-row lookup with a persona uses the persona unique index", async () => {
                assert.match(await plan(`SELECT * FROM "AnalyticsSchoolMetric" WHERE "schoolId"='bulk-7' AND "metricKey"='active_members' AND "definitionVersion"=1 AND persona='STAFF'`), /AnalyticsSchoolMetric_current_persona_key/);
            });
            it("reading one metric across all schools for the current version uses the (definitionVersion, metricKey) index", async () => {
                assert.match(await plan(`SELECT "schoolId", value, "asOf", status FROM "AnalyticsSchoolMetric" WHERE "definitionVersion"=1 AND "metricKey"='active_students'`), /AnalyticsSchoolMetric_definitionVersion_metricKey_idx/);
            });
            it("removing one school's rows (deactivation cleanup, and the FK cascade on School delete) is served by the schoolId index", async () => {
                assert.match(await plan(`DELETE FROM "AnalyticsSchoolMetric" WHERE "schoolId"='bulk-9'`), /AnalyticsSchoolMetric_schoolId_idx/);
            });
            it("the 30-day run purge uses the startedAt index", async () => {
                assert.match(await plan(`DELETE FROM "AnalyticsRefreshRun" WHERE "startedAt" < now() - interval '30 days'`), /AnalyticsRefreshRun_startedAt_idx/);
            });
        });
    });
});
