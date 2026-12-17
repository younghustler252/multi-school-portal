/*
| REM-013 (R2.2 piece 5): the report-card migrations on a POPULATED pre-revision school schema.
|
| Setup: a disposable schema made of every tenant migration BEFORE the expand migration, cards seeded the way the old application left
| them (published, draft, previously withdrawn), then the expand migration, the piece 3 follow-up and the backfill. Nothing here touches
| a live tenant: connectSafeTestDatabase refuses anything but a test database, and the schema is dropped afterwards.
|
| Re-run behaviour is asserted as it is DESIGNED: the expand migration is a one-shot (plain CREATE statements, applied once by the
| migration runner, which records it); running it twice fails atomically and changes nothing. The follow-up migration is re-runnable.
| The backfill is idempotent (see backfill.db.test.ts for the batch, rollback and reconcile cases).
|
| NOT proven here: the R0.2 fail-closed tenant migration rollout gate. That is an external release prerequisite.
*/
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { Pool, PoolClient } from "pg";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { connectSafeTestDatabase, dbTestsEnabled, skipReason } from "../helpers/test-database";
import { backfill, clientRunner, inventory, reconcile } from "../../src/modules/report-cards/migration/report-card-backfill";

const EXPAND = "20261211090000_report_card_revisions";
const FOLLOW_UP = "20261213090000_report_card_returned_is_open";
const RETURNED_IS_HISTORY = "20261217090000_report_card_returned_is_history";
const APPROVED_RETURN_REASSIGN = "20261217100000_report_card_approved_return_and_reassign";
const SNAPSHOT = { version: 1, generatedAt: "2026-02-01T10:00:00.000Z", fingerprint: ["cs1@2026-01-30T00:00:00.000Z"], result: { missing: [], average: 71.5 } };

describe("report card migrations on a populated pre-revision school", { skip: dbTestsEnabled ? false : skipReason }, () => {
	const dir = join(process.cwd(), "prisma", "tenant-migrations");
	const all = readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort();
	const sql = (m: string) => readFileSync(join(dir, m, "migration.sql"), "utf8");
	const schemas: string[] = []; const pools: Pool[] = []; const clients: PoolClient[] = [];
	let c: PoolClient;

	const open = async () => {
		const schema = `test_rc_mg_${randomBytes(4).toString("hex")}`; schemas.push(schema);
		const conn = await connectSafeTestDatabase(); pools.push(conn.pool); c = conn.client; clients.push(c);
		await c.query(`CREATE SCHEMA "${schema}"`); await c.query(`SET search_path TO "${schema}"`);
		for (const m of all.filter(m => m < EXPAND)) await c.query(sql(m));
	};
	const seedCard = async (status: string, o: { publishedAt?: Date | null; unpublishReason?: string | null } = {}) => {
		const id = randomUUID();
		await c.query("SET session_replication_role = replica");
		await c.query(`INSERT INTO "ReportCard"(id,"studentId","termId",status,"teacherRemark","principalRemark","totalScore","averageScore",position,"totalStudents",snapshot,"generatedById","generatedAt","publishedAt","publishedById","unpublishReason","createdAt","updatedAt")
			VALUES ($1,$2,'t1',$3,'Good','Keep going',430,71.5,3,30,$4,'gen-user','2026-02-01T10:00:00Z',$5,$6,$7,now(),now())`,
			[id, randomUUID(), status, JSON.stringify(SNAPSHOT), o.publishedAt ?? null, o.publishedAt ? "u1" : null, o.unpublishReason ?? null]);
		await c.query("SET session_replication_role = origin");
		return id;
	};
	const rejects = async (q: string, params: unknown[], code: string, what: string) => {
		await c.query("BEGIN");
		try { await c.query(q, params); await c.query("SET CONSTRAINTS ALL IMMEDIATE"); assert.fail(`${what}: the database accepted it`); }
		catch (e: any) { if (e.code === undefined) throw e; assert.equal(e.code, code, `${what}: ${e.message}`); }
		finally { await c.query("ROLLBACK"); }
	};
	const names = async (q: string) => (await c.query(q)).rows.map(r => r.n as string).sort();

	after(async () => {
		for (const k of clients) k.release();
		for (const p of pools) await p.end();
		if (!schemas.length) return;
		const { pool, client } = await connectSafeTestDatabase();
		for (const s of schemas) await client.query(`DROP SCHEMA IF EXISTS "${s}" CASCADE`);
		client.release(); await pool.end();
	});

	let released = "", draft = "", reopened = "";
	let before: Record<string, any>;

	it("applies the expand and follow-up migrations over existing cards without changing a single existing column value", async () => {
		await open();
		released = await seedCard("published", { publishedAt: new Date("2026-02-10T08:00:00Z") });
		draft = await seedCard("draft");
		reopened = await seedCard("draft", { unpublishReason: "Wrong remark" });
		const rows = async () => (await c.query(`SELECT * FROM "ReportCard" ORDER BY id`)).rows;
		before = Object.fromEntries((await rows()).map(r => [r.id, r]));
		await c.query("BEGIN"); await c.query(sql(EXPAND)); await c.query(sql(FOLLOW_UP)); await c.query(sql(RETURNED_IS_HISTORY)); await c.query(sql(APPROVED_RETURN_REASSIGN)); await c.query("COMMIT");
		for (const r of await rows()) {
			const { releasedRevisionId, openRevisionId, ...rest } = r;
			const { releasedRevisionId: _a, openRevisionId: _b, ...was } = before[r.id];
			assert.deepEqual(rest, was, `card ${r.id} is unchanged`);
			assert.deepEqual([releasedRevisionId, openRevisionId], [null, null]);
		}
	});

	it("creates the tables, the new columns and the settings default", async () => {
		assert.deepEqual(await names(`SELECT table_name n FROM information_schema.tables WHERE table_schema = current_schema() AND table_name IN ('ReportRelease','ReportCardRevision','ReportCardAction')`), ["ReportCardAction", "ReportCardRevision", "ReportRelease"]);
		assert.deepEqual(await names(`SELECT column_name n FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'ReportCard' AND column_name IN ('releasedRevisionId','openRevisionId')`), ["openRevisionId", "releasedRevisionId"]);
		const s = await c.query(`SELECT column_default d, is_nullable nl FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'SchoolSettings' AND column_name = 'reportReopenPolicy'`);
		assert.match(s.rows[0].d, /flag_outdated/); assert.equal(s.rows[0].nl, "NO");
	});

	it("creates the indexes (one released and one open revision per card; the open set excludes returned after the R2.3 migration) and the constraints", async () => {
		const idx = await c.query(`SELECT indexname n, indexdef d FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'ReportCardRevision'`);
		const def = (n: string) => idx.rows.find(r => r.n === n)?.d as string | undefined;
		assert.ok(def("ReportCardRevision_reportCardId_revisionNumber_key")?.includes("UNIQUE"), "one revision number per card");
		assert.ok(def("ReportCardRevision_one_released_per_card")?.includes("WHERE") && def("ReportCardRevision_one_released_per_card")!.includes("'released'"));
		const open = def("ReportCardRevision_one_open_per_card")!;
		assert.ok(open.includes("UNIQUE") && !open.includes("'returned'") && open.includes("'approved'"), open);
		const cons = await names(`SELECT conname n FROM pg_constraint WHERE connamespace = current_schema()::regnamespace`);
		for (const n of ["ReportCardRevision_reportCardId_fkey", "ReportCardRevision_basedOn_fkey", "ReportCardRevision_releaseId_fkey", "ReportCardAction_revision_fkey", "ReportCard_releasedRevision_fkey", "ReportCard_openRevision_fkey", "SchoolSettings_reportReopenPolicy_check"]) assert.ok(cons.includes(n), `constraint ${n}`);
	});

	it("creates the guard, pointer, append-only and reference triggers", async () => {
		const t = await names(`SELECT tgname n FROM pg_trigger WHERE NOT tgisinternal AND tgrelid::regclass::text LIKE '%Report%'`);
		for (const n of ["ReportCardRevision_guard", "ReportCard_pointers_coherent", "ReportCardRevision_pointers_coherent", "ReportCardAction_append_only", "ReportCardAction_no_truncate", "ReportRelease_append_only", "ReportRelease_no_truncate", "ReportCardAction_refers_check"]) assert.ok(t.includes(n), `trigger ${n}`);
	});

	it("rejects an unknown reopen policy", async () => {
		await rejects(`INSERT INTO "SchoolSettings"(id,"reportReopenPolicy","updatedAt") VALUES (gen_random_uuid()::text,'whatever',now())`, [], "23514", "reportReopenPolicy check");
	});

	it("backfills the populated school, then reconciles clean", async () => {
		const db = clientRunner(c);
		const report = await backfill(db);
		assert.ok(report.termsProcessed >= 1);
		assert.equal((await inventory(db)).totalCards, 3);
		assert.equal((await reconcile(db)).ok, true);
		const card = (await c.query(`SELECT * FROM "ReportCard" WHERE id = $1`, [released])).rows[0];
		const rev = (await c.query(`SELECT * FROM "ReportCardRevision" WHERE id = $1`, [card.releasedRevisionId])).rows[0];
		assert.equal(rev.status, "released"); assert.equal(rev.origin, "backfill"); assert.equal(rev.teacherRemark, "Good");
		const d = (await c.query(`SELECT * FROM "ReportCard" WHERE id = $1`, [draft])).rows[0];
		assert.deepEqual([d.releasedRevisionId, d.openRevisionId === null], [null, false], "a draft card gets an open draft and no released revision");
		const re = (await c.query(`SELECT * FROM "ReportCard" WHERE id = $1`, [reopened])).rows[0];
		assert.ok(re.openRevisionId, "a card with an unpublish reason keeps its work as an open draft");
	});

	it("is re-run safe where designed: the backfill and the follow-up migrations change nothing the second time", async () => {
		const counts = async () => (await c.query(`SELECT (SELECT count(*) FROM "ReportCardRevision")::int r, (SELECT count(*) FROM "ReportCardAction")::int a`)).rows[0];
		const was = await counts();
		await backfill(clientRunner(c));
		assert.deepEqual(await counts(), was, "backfill again: nothing new");
		await c.query("BEGIN"); await c.query(sql(FOLLOW_UP)); await c.query(sql(RETURNED_IS_HISTORY)); await c.query(sql(APPROVED_RETURN_REASSIGN)); await c.query("COMMIT");
		assert.deepEqual(await counts(), was);
		const open = (await c.query(`SELECT indexdef d FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'ReportCardRevision_one_open_per_card'`)).rows;
		assert.equal(open.length, 1, "exactly one open-revision index after the follow-ups ran twice");
	});

	it("the expand migration is a ONE-SHOT by design: a second run fails as a whole and leaves the data and structure as they were", async () => {
		const was = (await c.query(`SELECT (SELECT count(*) FROM "ReportCardRevision")::int r, (SELECT count(*) FROM "ReportRelease")::int e`)).rows[0];
		await c.query("BEGIN");
		await assert.rejects(c.query(sql(EXPAND)), (e: any) => e.code === "42P07" || e.code === "42710");
		await c.query("ROLLBACK");
		assert.deepEqual((await c.query(`SELECT (SELECT count(*) FROM "ReportCardRevision")::int r, (SELECT count(*) FROM "ReportRelease")::int e`)).rows[0], was);
		assert.equal((await c.query(`SELECT 1 FROM pg_trigger WHERE tgname = 'ReportCardRevision_guard' AND tgrelid = '"ReportCardRevision"'::regclass`)).rowCount, 1);
	});

	it("after the backfill the database itself protects history: released content, deletion, a second released revision, actions and releases", async () => {
		const card = (await c.query(`SELECT "releasedRevisionId" r FROM "ReportCard" WHERE id = $1`, [released])).rows[0];
		await rejects(`UPDATE "ReportCardRevision" SET "teacherRemark" = 'edited' WHERE id = $1`, [card.r], "23001", "editing a released revision");
		await rejects(`UPDATE "ReportCardRevision" SET "snapshot" = '{}'::jsonb WHERE id = $1`, [card.r], "23001", "editing released content");
		await rejects(`DELETE FROM "ReportCardRevision" WHERE id = $1`, [card.r], "23001", "deleting a revision");
		await rejects(`UPDATE "ReportCardRevision" SET status = 'draft' WHERE id = $1`, [card.r], "23514", "released -> draft");
		await rejects(`UPDATE "ReportCardRevision" SET status = 'released' WHERE id = (SELECT "openRevisionId" FROM "ReportCard" WHERE id = $1)`, [draft], "23514", "a draft jumping to released with no pointer to it (the pointer check at commit)");
		await rejects(`TRUNCATE "ReportCardAction"`, [], "23001", "truncating the action history");
		await rejects(`TRUNCATE "ReportRelease"`, [], "0A000", "truncating the release history (refused by the foreign keys that reference it, before the trigger is reached)");
		const act = await c.query(`SELECT id FROM "ReportCardAction" LIMIT 1`);
		if (act.rowCount) {
			await rejects(`UPDATE "ReportCardAction" SET "action" = 'x' WHERE id = $1`, [act.rows[0].id], "23001", "editing an action");
			await rejects(`DELETE FROM "ReportCardAction" WHERE id = $1`, [act.rows[0].id], "23001", "deleting an action");
		}
	});

	it("rejects a card whose pointer names a revision of another card", async () => {
		const a = (await c.query(`SELECT "releasedRevisionId" r FROM "ReportCard" WHERE id = $1`, [released])).rows[0].r;
		await rejects(`UPDATE "ReportCard" SET "releasedRevisionId" = $1 WHERE id = $2`, [a, draft], "23503", "a pointer into another card's history");
	});
});
