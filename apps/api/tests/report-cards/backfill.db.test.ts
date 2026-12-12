/*
| R2.2 piece 2: the historical backfill on a school that ALREADY has report cards.
| Every test builds a throwaway schema with all tenant migrations older than the revisions migration, saves legacy cards,
| applies ONLY the expand migration, then runs the backfill with real transactions (BEGIN/COMMIT, deferred checks at COMMIT).
| Runs only when TEST_DATABASE_URL is set (database name must contain "test").
*/
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { Pool, PoolClient } from "pg";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { connectSafeTestDatabase, dbTestsEnabled, skipReason } from "../helpers/test-database";
import { backfill, backfillTerm, BackfillFailedError, clientRunner, inventory, reconcile, SqlRunner } from "../../src/modules/report-cards/migration/report-card-backfill";

const EXPAND = "20261211090000_report_card_revisions";
const VALID = { version: 1, generatedAt: "2026-02-01T10:00:00.000Z", fingerprint: ["cs1@2026-01-30T00:00:00.000Z", "cs2@2026-01-31T00:00:00.000Z"], result: { missing: [], average: 71.5 } };

describe("report card backfill on a populated school", { skip: dbTestsEnabled ? false : skipReason }, () => {
	const dir = join(process.cwd(), "prisma", "tenant-migrations");
	const all = readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort();
	const sql = (m: string) => readFileSync(join(dir, m, "migration.sql"), "utf8");
	const schemas: string[] = [];
	const pools: Pool[] = [];
	let c: PoolClient; let db: SqlRunner;
	const clients: PoolClient[] = [];

	const publishedAt = new Date("2026-02-10T08:00:00Z");
	const generatedAt = new Date("2026-02-01T10:00:00Z");

	const open = async (applyExpand: boolean) => {
		const schema = `test_rc_bf_${randomBytes(4).toString("hex")}`; schemas.push(schema);
		const conn = await connectSafeTestDatabase(); pools.push(conn.pool);
		c = conn.client; clients.push(c);
		await c.query(`CREATE SCHEMA "${schema}"`); await c.query(`SET search_path TO "${schema}"`);
		for (const m of all.filter(m => m < EXPAND)) await c.query(sql(m));
		if (applyExpand) await c.query(sql(EXPAND));
		db = clientRunner(c);
	};
	const seed = async (o: Record<string, unknown> = {}) => {
		const id = randomUUID();
		const v = { status: "draft", snapshot: VALID, termId: "t1", teacherRemark: "Good", principalRemark: "Keep going", totalScore: 430, averageScore: 71.5, position: 3, totalStudents: 30,
			generatedById: "gen-user", generatedAt, publishedAt: null, publishedById: null, unpublishReason: null, pdfUrl: null, emailSentAt: null, ...o };
		await c.query("SET session_replication_role = replica");
		await c.query(`INSERT INTO "ReportCard"(id,"studentId","termId",status,"teacherRemark","principalRemark","totalScore","averageScore",position,"totalStudents",snapshot,"generatedById","generatedAt","publishedAt","publishedById","unpublishReason","pdfUrl","emailSentAt","createdAt","updatedAt")
			VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,now(),now())`,
			[id, randomUUID(), v.termId, v.status, v.teacherRemark, v.principalRemark, v.totalScore, v.averageScore, v.position, v.totalStudents,
				v.snapshot === null ? null : JSON.stringify(v.snapshot), v.generatedById, v.generatedAt, v.publishedAt, v.publishedById, v.unpublishReason, v.pdfUrl, v.emailSentAt]);
		await c.query("SET session_replication_role = origin");
		return id;
	};
	const revisions = async (cardId: string) => (await c.query(`SELECT * FROM "ReportCardRevision" WHERE "reportCardId" = $1 ORDER BY "revisionNumber"`, [cardId])).rows;
	const cardRow = async (cardId: string) => (await c.query(`SELECT * FROM "ReportCard" WHERE id = $1`, [cardId])).rows[0];
	const count = async (table: string) => (await c.query(`SELECT count(*)::int n FROM "${table}"`)).rows[0].n as number;

	after(async () => {
		for (const k of clients) k.release();
		for (const p of pools) await p.end();
		if (!schemas.length) return;
		const { pool, client } = await connectSafeTestDatabase();
		for (const s of schemas) await client.query(`DROP SCHEMA IF EXISTS "${s}" CASCADE`);
		client.release(); await pool.end();
	});

	it("classifies B1 to B4, a published card without snapshot and an invalid snapshot, and lists what it cannot classify", async () => {
		await open(true);
		await seed({ status: "published", publishedAt, publishedById: "pub-user" });
		await seed({ status: "sent", publishedAt, publishedById: "pub-user", pdfUrl: "x.pdf", emailSentAt: publishedAt });
		await seed({ status: "draft" });
		await seed({ status: "generated" });
		await seed({ status: "draft", unpublishReason: "Wrong marks for maths" });
		await seed({ status: "published", publishedAt, publishedById: "pub-user", unpublishReason: "Still set" });
		await seed({ status: "draft", snapshot: null });
		await seed({ status: "generated", snapshot: null });
		const noSnap = await seed({ status: "published", snapshot: null, publishedAt });
		const bad = await seed({ status: "draft", snapshot: { version: 1, fingerprint: "nope" } });
		const inv = await inventory(db);
		assert.deepEqual([inv.totalCards, inv.B1, inv.B2, inv.B3, inv.B4, inv.invalid, inv.alreadyHaveRevisions], [10, 2, 2, 3, 2, 1, 0]);
		assert.deepEqual(inv.legacyColumns, { pdfUrl: 1, emailSentAt: 1, smsSentAt: 0 });
		assert.equal(inv.termsToBackfill, 1);
		assert.equal(inv.maxCardsPerTerm, 6);
		assert.equal(inv.b3Draft, 2);
		assert.equal(inv.anomalies.publishedWithUnpublishReason, 1);
		assert.equal(inv.anomalies.b3PublishedOrSent, 1);
		assert.equal(inv.anomalies.releasedWithoutPublishedAt, 0);
		assert.equal(inv.unclassifiedTotal, 2);
		assert.deepEqual(inv.unclassified.map(u => [u.cardId, u.reason]).sort(), [[bad, "snapshot_invalid"], [noSnap, "published_without_snapshot"]].sort());
	});

	it("B1: a released revision 1 with only the stamps the card really had, content copied, no invented history", async () => {
		await open(true);
		const id = await seed({ status: "sent", publishedAt, publishedById: "pub-user" });
		const before = await cardRow(id);
		await backfill(db);
		const [rev, ...more] = await revisions(id);
		assert.equal(more.length, 0);
		assert.deepEqual([rev.status, rev.origin, rev.revisionNumber], ["released", "backfill", 1]);
		assert.deepEqual(rev.snapshot, VALID);
		assert.deepEqual(rev.sourceFingerprint, VALID.fingerprint);
		assert.deepEqual([rev.teacherRemark, rev.principalRemark, rev.totalScore, rev.averageScore, rev.position, rev.totalStudents], ["Good", "Keep going", 430, 71.5, 3, 30]);
		assert.equal(rev.releasedAt.getTime(), publishedAt.getTime());
		assert.equal(rev.releasedById, "pub-user");
		assert.equal(rev.createdById, "gen-user");
		for (const k of ["releaseId", "contentHash", "templateVersionId", "brandingSnapshotId", "submittedAt", "submittedById", "approvedAt", "approvedById", "supersededAt", "withdrawnAt", "basedOnRevisionId", "amendmentReason"]) assert.equal(rev[k], null, k);
		const after = await cardRow(id);
		assert.equal(after.releasedRevisionId, rev.id);
		assert.equal(after.openRevisionId, null);
		for (const k of Object.keys(before).filter(k => !["releasedRevisionId", "openRevisionId"].includes(k))) assert.deepEqual(after[k], before[k], `legacy column ${k} is untouched`);
		assert.equal(await count("ReportCardAction"), 0);
		assert.equal(await count("ReportRelease"), 0);
	});

	it("unknown historical actor and date stay NULL: a published card with no publishedAt or publishedById is released with empty stamps", async () => {
		await open(true);
		const a = await seed({ status: "published", publishedAt: null, publishedById: null });
		const b = await seed({ status: "published", publishedAt, publishedById: null });
		const d = await seed({ status: "draft", generatedById: null, generatedAt: null, publishedAt, publishedById: "stray" });
		assert.equal((await inventory(db)).anomalies.releasedWithoutPublishedAt, 1);
		await backfill(db);
		const [ra] = await revisions(a); const [rb] = await revisions(b); const [rd] = await revisions(d);
		assert.deepEqual([ra.status, ra.releasedAt, ra.releasedById], ["released", null, null]);
		assert.deepEqual([rb.releasedAt.getTime(), rb.releasedById], [publishedAt.getTime(), null]);
		assert.deepEqual([rd.status, rd.releasedAt, rd.releasedById, rd.createdById], ["draft", null, null, null]);
		assert.equal((await cardRow(a)).releasedRevisionId, ra.id);
	});

	it("B2 and B4: a draft revision and the open pointer; a previously unpublished card gets its latest snapshot as a draft and no released revision", async () => {
		await open(true);
		const b2 = await seed({ status: "generated" });
		const b4 = await seed({ status: "draft", unpublishReason: "Wrong marks for maths", publishedAt: null });
		await backfill(db);
		for (const id of [b2, b4]) {
			const [rev, ...more] = await revisions(id);
			assert.equal(more.length, 0);
			assert.deepEqual([rev.status, rev.origin, rev.releasedAt, rev.releasedById], ["draft", "backfill", null, null]);
			assert.deepEqual(rev.snapshot, VALID);
			const card = await cardRow(id);
			assert.deepEqual([card.openRevisionId, card.releasedRevisionId], [rev.id, null]);
		}
		assert.equal((await cardRow(b4)).unpublishReason, "Wrong marks for maths");
		assert.equal((await c.query(`SELECT count(*)::int n FROM "ReportCardRevision" WHERE status = 'released'`)).rows[0].n, 0);
	});

	it("B3 and invalid snapshots get no revision and no pointer; the card row is left exactly as it was", async () => {
		await open(true);
		const ids = [await seed({ snapshot: null }), await seed({ status: "published", snapshot: null, publishedAt }), await seed({ snapshot: { fingerprint: [], result: "x" } }), await seed({ snapshot: [] })];
		const before = await Promise.all(ids.map(cardRow));
		const report = await backfill(db);
		assert.equal(report.termsProcessed, 0);
		assert.equal(await count("ReportCardRevision"), 0);
		assert.deepEqual(await Promise.all(ids.map(cardRow)), before);
		const rec = await reconcile(db);
		assert.equal(rec.ok, false);
		assert.deepEqual(rec.checks.filter(x => !x.ok).map(x => [x.name, x.count]), [["published_without_released_revision", 1]]);
		assert.deepEqual([rec.b3Remaining, rec.b3DraftRemaining], [2, 1]);
	});

	it("B4: any card with an unpublishReason becomes a draft revision, published or not; no released history is invented; reconcile fails until a published one is resolved", async () => {
		await open(true);
		const published = await seed({ status: "published", publishedAt, publishedById: "pub-user", unpublishReason: "stale reason" });
		const sent = await seed({ status: "sent", publishedAt, publishedById: "pub-user", unpublishReason: "stale reason" });
		const draft = await seed({ status: "generated", unpublishReason: "Wrong marks" });
		const inv = await inventory(db);
		assert.deepEqual([inv.B1, inv.B4, inv.anomalies.publishedWithUnpublishReason], [0, 3, 2]);
		await backfill(db);
		for (const id of [published, sent, draft]) {
			const [rev] = await revisions(id);
			assert.deepEqual([rev.status, rev.releasedAt, rev.releasedById, rev.releaseId], ["draft", null, null, null]);
			assert.deepEqual(rev.snapshot, VALID);
			const card = await cardRow(id);
			assert.deepEqual([card.releasedRevisionId, card.openRevisionId], [null, rev.id]);
			assert.equal(card.unpublishReason, id === draft ? "Wrong marks" : "stale reason");
		}
		assert.equal(await count("ReportCardAction"), 0);
		let rec = await reconcile(db);
		assert.deepEqual(rec.checks.filter(x => !x.ok).map(x => [x.name, x.count]), [["published_without_released_revision", 2]]);
		await c.query(`UPDATE "ReportCard" SET status = 'draft', "publishedAt" = NULL, "publishedById" = NULL WHERE id IN ($1, $2)`, [published, sent]);
		rec = await reconcile(db);
		assert.equal(rec.ok, true);
	});

	it("reconcile fails a published/sent B4 card even when a released revision and releasedRevisionId exist (a pointer never overrides B4)", async () => {
		await open(true);
		const id = await seed({ status: "published", publishedAt, publishedById: "u", unpublishReason: "Wrong marks" });
		const rev = randomUUID();
		await c.query("BEGIN");
		await c.query(`INSERT INTO "ReportCardRevision"(id,"reportCardId","revisionNumber",status,origin,snapshot,"releasedAt","releasedById") VALUES ($1,$2,1,'released','backfill',$3,$4,'u')`, [rev, id, JSON.stringify(VALID), publishedAt]);
		await c.query(`UPDATE "ReportCard" SET "releasedRevisionId" = $2 WHERE id = $1`, [id, rev]);
		await c.query("COMMIT");
		const rec = await reconcile(db);
		assert.equal(rec.ok, false);
		assert.deepEqual(rec.checks.find(x => x.name === "published_without_released_revision")?.count, 1);
		await c.query(`UPDATE "ReportCard" SET "unpublishReason" = NULL WHERE id = $1`, [id]);
		assert.equal((await reconcile(db)).ok, true);
	});

	it("reconcile fails for a published/sent card with no valid released revision and passes once every one has one", async () => {
		await open(true);
		const good = await seed({ status: "published", publishedAt, publishedById: "u" });
		const missing = await seed({ status: "sent", snapshot: null, publishedAt });
		await backfill(db);
		let rec = await reconcile(db);
		assert.deepEqual(rec.checks.filter(x => !x.ok).map(x => [x.name, x.count]), [["published_without_released_revision", 1]]);
		await c.query(`UPDATE "ReportCard" SET status = 'draft' WHERE id = $1`, [missing]);
		rec = await reconcile(db);
		assert.equal(rec.ok, true);
		assert.deepEqual([rec.b3Remaining, rec.b3DraftRemaining], [1, 1]);
		assert.equal((await cardRow(good)).releasedRevisionId, (await revisions(good))[0].id);
	});

	it("B4 precedence: every non-null unpublishReason is B4 whatever the status or snapshot; a B4 without a usable snapshot is surfaced and never backfilled", async () => {
		await open(true);
		const draftNull = await seed({ status: "draft", snapshot: null, unpublishReason: "Wrong marks" });
		const draftBad = await seed({ status: "generated", snapshot: { fingerprint: "x" }, unpublishReason: "Wrong marks" });
		const pubNull = await seed({ status: "published", snapshot: null, publishedAt, publishedById: "u", unpublishReason: "Wrong marks" });
		const sentBad = await seed({ status: "sent", snapshot: { result: {} }, publishedAt, publishedById: "u", unpublishReason: "Wrong marks" });
		const good = await seed({ status: "published", publishedAt, publishedById: "u", unpublishReason: "Wrong marks" });
		const plainNull = await seed({ status: "draft", snapshot: null });
		const inv = await inventory(db);
		assert.deepEqual([inv.totalCards, inv.B4, inv.b4Backfillable, inv.b4Unusable, inv.B3, inv.invalid, inv.B1, inv.B2], [6, 5, 1, 4, 1, 0, 0, 0]);
		assert.equal(inv.anomalies.publishedWithUnpublishReason, 3);
		assert.equal(inv.anomalies.b3PublishedOrSent, 0);
		assert.equal(inv.unclassifiedTotal, 4);
		assert.deepEqual(inv.unclassified.map(u => [u.cardId, u.reason]).sort(), [
			[draftNull, "b4_snapshot_missing"], [draftBad, "b4_snapshot_invalid"], [pubNull, "b4_snapshot_missing"], [sentBad, "b4_snapshot_invalid"]].sort());
		const before = await Promise.all([draftNull, draftBad, pubNull, sentBad, plainNull].map(cardRow));
		const report = await backfill(db);
		assert.deepEqual([report.drafts, report.released], [1, 0]);
		for (const id of [draftNull, draftBad, pubNull, sentBad, plainNull]) assert.equal((await revisions(id)).length, 0);
		assert.deepEqual(await Promise.all([draftNull, draftBad, pubNull, sentBad, plainNull].map(cardRow)), before);
		assert.equal((await revisions(good))[0].status, "draft");
		const rec = await reconcile(db);
		assert.equal(rec.checks.find(x => x.name === "published_without_released_revision")?.count, 3);
		assert.equal(rec.ok, false);
		assert.deepEqual([rec.b4Unusable, rec.b3Remaining, rec.b3DraftRemaining], [4, 1, 1]);
	});

	it("a published B4 with a missing snapshot still fails reconcile even if a released revision and pointer exist", async () => {
		await open(true);
		const id = await seed({ status: "published", snapshot: null, publishedAt, publishedById: "u", unpublishReason: "Wrong marks" });
		const rev = randomUUID();
		await c.query("BEGIN");
		await c.query(`INSERT INTO "ReportCardRevision"(id,"reportCardId","revisionNumber",status,origin,snapshot,"releasedAt","releasedById") VALUES ($1,$2,1,'released','backfill',$3,$4,'u')`, [rev, id, JSON.stringify(VALID), publishedAt]);
		await c.query(`UPDATE "ReportCard" SET "releasedRevisionId" = $2 WHERE id = $1`, [id, rev]);
		await c.query("COMMIT");
		assert.equal((await reconcile(db)).checks.find(x => x.name === "published_without_released_revision")?.count, 1);
	});

	it("is idempotent: a second and third run change nothing", async () => {
		await open(true);
		await seed({ status: "published", publishedAt, publishedById: "u" });
		await seed({ status: "draft" });
		await seed({ status: "draft", termId: "t2" });
		await seed({ snapshot: null });
		const first = await backfill(db);
		assert.deepEqual([first.termsProcessed, first.released, first.drafts, first.releasedPointersSet, first.openPointersSet], [2, 1, 2, 1, 2]);
		const snapshot = JSON.stringify([(await c.query(`SELECT * FROM "ReportCardRevision" ORDER BY id`)).rows, (await c.query(`SELECT * FROM "ReportCard" ORDER BY id`)).rows]);
		for (let i = 0; i < 2; i++) {
			const again = await backfill(db);
			assert.deepEqual([again.termsProcessed, again.released, again.drafts, again.releasedPointersSet, again.openPointersSet], [0, 0, 0, 0, 0]);
		}
		assert.equal(JSON.stringify([(await c.query(`SELECT * FROM "ReportCardRevision" ORDER BY id`)).rows, (await c.query(`SELECT * FROM "ReportCard" ORDER BY id`)).rows]), snapshot);
		assert.equal(await count("ReportCardRevision"), 3);
		const inv = await inventory(db);
		assert.deepEqual([inv.alreadyHaveRevisions, inv.B1, inv.B2, inv.B3], [3, 0, 0, 1]);
		assert.equal((await backfillTerm(db, "t1")).released, 0);
	});

	it("never touches a card that already has revisions or pointers (new-application data survives the backfill)", async () => {
		await open(true);
		const created = await seed({ status: "draft" });
		const rev1 = randomUUID(); const rev2 = randomUUID();
		await c.query("BEGIN");
		await c.query(`INSERT INTO "ReportCardRevision"(id,"reportCardId","revisionNumber",status,origin,snapshot,"teacherRemark") VALUES ($1,$2,1,'draft','generated','{"mine":true}','from the app')`, [rev1, created]);
		await c.query(`UPDATE "ReportCard" SET "openRevisionId" = $2 WHERE id = $1`, [created, rev1]);
		await c.query("COMMIT");
		const amended = await seed({ status: "published", publishedAt, publishedById: "u" });
		await c.query("BEGIN");
		await c.query(`INSERT INTO "ReportCardRevision"(id,"reportCardId","revisionNumber",status,origin,snapshot,"releasedAt","releasedById") VALUES ($1,$2,1,'released','backfill',$3,$4,'u')`, [rev2, amended, JSON.stringify(VALID), publishedAt]);
		await c.query(`UPDATE "ReportCard" SET "releasedRevisionId" = $2 WHERE id = $1`, [amended, rev2]);
		await c.query("COMMIT");
		const before = [await cardRow(created), await cardRow(amended), await revisions(created), await revisions(amended)];
		const report = await backfill(db);
		assert.equal(report.termsProcessed, 0);
		assert.deepEqual([await cardRow(created), await cardRow(amended), await revisions(created), await revisions(amended)], before);
		assert.deepEqual((await revisions(created))[0].snapshot, { mine: true });
	});

	it("fills a pointer that is NULL but never overwrites a pointer that is set", async () => {
		await open(true);
		const id = await seed({ status: "published", publishedAt, publishedById: "u" });
		const rev = randomUUID();
		await c.query("SET session_replication_role = replica");
		await c.query(`INSERT INTO "ReportCardRevision"(id,"reportCardId","revisionNumber",status,origin,snapshot,"releasedAt","releasedById") VALUES ($1,$2,1,'released','backfill',$3,$4,'u')`, [rev, id, JSON.stringify(VALID), publishedAt]);
		await c.query("SET session_replication_role = origin");
		assert.equal((await cardRow(id)).releasedRevisionId, null);
		const report = await backfill(db);
		assert.deepEqual([report.released, report.releasedPointersSet], [0, 1]);
		assert.equal((await cardRow(id)).releasedRevisionId, rev);
		const again = await backfill(db);
		assert.equal(again.termsProcessed, 0);
		assert.equal((await cardRow(id)).releasedRevisionId, rev);
	});

	it("works in term-sized batches and reconciles the totals", async () => {
		await open(true);
		for (let i = 0; i < 4; i++) await seed({ termId: "t1", status: i % 2 ? "published" : "draft", publishedAt: i % 2 ? publishedAt : null, publishedById: i % 2 ? "u" : null });
		for (let i = 0; i < 3; i++) await seed({ termId: "t2" });
		await seed({ termId: "t3", status: "published", publishedAt, publishedById: "u" });
		await seed({ termId: "t3", snapshot: null });
		const report = await backfill(db);
		assert.deepEqual(report.batches.map(b => [b.termId, b.released, b.drafts]), [["t1", 2, 2], ["t2", 0, 3], ["t3", 1, 0]]);
		assert.deepEqual([report.termsProcessed, report.released, report.drafts], [3, 3, 5]);
		const rec = await reconcile(db);
		assert.deepEqual(rec.checks.filter(x => !x.ok), []);
		assert.equal(rec.ok, true);
		assert.equal(rec.contentDrift, 0);
		const only = await open(true).then(async () => { await seed({ termId: "a" }); await seed({ termId: "b" }); return backfill(db, { termIds: ["b"] }); });
		assert.deepEqual(only.batches.map(b => b.termId), ["b"]);
		assert.equal((await reconcile(db)).checks.find(x => x.name === "unmigrated_valid_cards")!.count, 1);
	});

	it("reconciliation detects a missing pointer, an unmigrated card and invented provenance", async () => {
		await open(true);
		const id = await seed({ status: "draft" });
		let rec = await reconcile(db);
		assert.deepEqual(rec.checks.filter(x => !x.ok).map(x => x.name).sort(), ["unmigrated_valid_cards", "valid_cards_without_pointer"]);
		await backfill(db);
		assert.equal((await reconcile(db)).ok, true);
		await c.query("BEGIN");
		await c.query(`SET LOCAL session_replication_role = replica`);
		await c.query(`UPDATE "ReportCard" SET "openRevisionId" = NULL WHERE id = $1`, [id]);
		await c.query(`UPDATE "ReportCardRevision" SET "templateVersionId" = 'tv' WHERE "reportCardId" = $1`, [id]);
		await c.query("COMMIT");
		rec = await reconcile(db);
		assert.deepEqual(rec.checks.filter(x => !x.ok).map(x => x.name).sort(), ["invented_provenance", "open_revisions_unpointed", "valid_cards_without_pointer"].sort());
	});

	it("a failed batch rolls back completely, earlier terms stay done, and a retry finishes the rest", async () => {
		await open(true);
		await seed({ termId: "t1", status: "published", publishedAt, publishedById: "u" });
		await seed({ termId: "t2" }); await seed({ termId: "t2" });
		await seed({ termId: "t3" });
		let calls = 0;
		const flaky: SqlRunner = { query: (t, p) => db.query(t, p), transaction: work => db.transaction(async tx => { const out = await work(tx); if (++calls === 2) throw new Error("connection lost"); return out; }) };
		await assert.rejects(() => backfill(flaky), (e: unknown) => {
			assert.ok(e instanceof BackfillFailedError);
			assert.equal(e.termId, "t2");
			assert.equal(e.completed.termsProcessed, 1);
			assert.match(e.message, /connection lost/);
			return true;
		});
		assert.equal(await count("ReportCardRevision"), 1);
		assert.equal((await c.query(`SELECT count(*)::int n FROM "ReportCard" WHERE "openRevisionId" IS NOT NULL`)).rows[0].n, 0);
		const retry = await backfill(db);
		assert.deepEqual(retry.batches.map(b => b.termId), ["t2", "t3"]);
		assert.equal(await count("ReportCardRevision"), 4);
		assert.equal((await reconcile(db)).ok, true);
	});

	it("a real database error inside a batch fails closed, leaves that term untouched, and succeeds on retry once the cause is fixed", async () => {
		await open(true);
		await seed({ termId: "t1" });
		const bad = await seed({ termId: "t2", totalStudents: 999 });
		await seed({ termId: "t2" });
		await c.query(`ALTER TABLE "ReportCardRevision" ADD CONSTRAINT "test_boom" CHECK ("totalStudents" IS DISTINCT FROM 999)`);
		await assert.rejects(() => backfill(db), (e: unknown) => e instanceof BackfillFailedError && e.termId === "t2" && e.completed.termsProcessed === 1 && /test_boom/.test(e.message));
		assert.equal(await count("ReportCardRevision"), 1);
		assert.equal((await revisions(bad)).length, 0);
		assert.equal((await c.query(`SELECT count(*)::int n FROM "ReportCard" WHERE "termId" = 't2' AND "openRevisionId" IS NOT NULL`)).rows[0].n, 0);
		await c.query(`ALTER TABLE "ReportCardRevision" DROP CONSTRAINT "test_boom"`);
		const retry = await backfill(db);
		assert.deepEqual(retry.batches.map(x => [x.termId, x.drafts]), [["t2", 2]]);
		assert.equal((await reconcile(db)).ok, true);
	});

	it("the expand migration on a school with cards changes no existing row, and a school with no cards backfills to nothing", async () => {
		await open(false);
		const id = await seed({ status: "published", publishedAt, publishedById: "u" });
		const before = await cardRow(id);
		await c.query(sql(EXPAND));
		const after = await cardRow(id);
		assert.deepEqual({ ...after, releasedRevisionId: undefined, openRevisionId: undefined }, { ...before, releasedRevisionId: undefined, openRevisionId: undefined });
		assert.deepEqual([after.releasedRevisionId, after.openRevisionId], [null, null]);
		await open(true);
		const report = await backfill(db);
		assert.deepEqual([report.termsProcessed, (await inventory(db)).totalCards, (await reconcile(db)).ok], [0, 0, true]);
	});
});
