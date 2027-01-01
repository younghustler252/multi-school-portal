/*
| R2.2 piece 1: the database rules of report card revisions, proved on real PostgreSQL (no application code involved).
| A throwaway schema gets every tenant migration; each test then tries to break one rule directly with SQL.
| Runs only when TEST_DATABASE_URL is set (database name must contain "test").
*/
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { Pool, PoolClient } from "pg";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { connectSafeTestDatabase, dbTestsEnabled, skipReason } from "../helpers/test-database";

describe("report card revision integrity", { skip: dbTestsEnabled ? false : skipReason }, () => {
	const schema = `test_rc_rev_${randomBytes(4).toString("hex")}`;
	let pool: Pool; let c: PoolClient;
	const dir = join(process.cwd(), "prisma", "tenant-migrations");

	const q = (text: string, params: unknown[] = []) => c.query(text, params);
	const rejects = async (text: string, params: unknown[], code: string | RegExp) => {
		await q("SAVEPOINT t");
		try { await q(text, params); } catch (e: any) {
			await q("ROLLBACK TO SAVEPOINT t");
			assert.ok(typeof code === "string" ? e.code === code : code.test(e.message), `unexpected error ${e.code}: ${e.message}`);
			return;
		}
		await q("ROLLBACK TO SAVEPOINT t");
		assert.fail(`expected rejection (${code}): ${text}`);
	};

	const card = async () => {
		const id = randomUUID();
		await q(`INSERT INTO "ReportCard"(id,"studentId","termId","updatedAt") VALUES ($1,$2,$3,now())`, [id, randomUUID(), randomUUID()]);
		return id;
	};
	const revision = async (cardId: string, n: number, status = "draft", extra: Record<string, unknown> = {}) => {
		const id = randomUUID();
		await q(`INSERT INTO "ReportCardRevision"(id,"reportCardId","revisionNumber",status,origin,snapshot,"teacherRemark") VALUES ($1,$2,$3,$4,$5,'{"a":1}','first')`,
			[id, cardId, n, status, extra.origin ?? "generated"]);
		return id;
	};
	const action = async (cardId: string, revId: string, act = "generate", refers: string | null = null) => {
		const id = randomUUID();
		await q(`INSERT INTO "ReportCardAction"(id,"reportCardId","revisionId",action,"refersToActionId") VALUES ($1,$2,$3,$4,$5)`, [id, cardId, revId, act, refers]);
		return id;
	};
	const setStatus = (id: string, to: string, stamps = "") => q(`UPDATE "ReportCardRevision" SET status = $2 ${stamps} WHERE id = $1`, [id, to]);

	before(async () => {
		({ pool, client: c } = await connectSafeTestDatabase());
		await c.query(`CREATE SCHEMA "${schema}"`); await c.query(`SET search_path TO "${schema}"`);
		for (const m of readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort()) {
			await c.query(readFileSync(join(dir, m, "migration.sql"), "utf8"));
		}
		// the student and term rows are not the subject of these tests: drop only the links to them in this throwaway schema
		for (const [t, k] of [["ReportCard", "ReportCard_studentId_fkey"], ["ReportCard", "ReportCard_termId_fkey"], ["ReportRelease", "ReportRelease_termId_fkey"]]) {
			await c.query(`ALTER TABLE "${t}" DROP CONSTRAINT "${k}"`);
		}
	});
	after(async () => {
		if (c) c.release();
		if (pool) await pool.end();
		const safe = await connectSafeTestDatabase(); await safe.client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); safe.client.release(); await safe.pool.end();
	});
	beforeEach(async () => { await q("ROLLBACK"); await q("BEGIN"); });

	it("creates a revision, an action and points the card at its open revision", async () => {
		const cid = await card(); const r = await revision(cid, 1);
		await action(cid, r);
		await q(`UPDATE "ReportCard" SET "openRevisionId" = $2 WHERE id = $1`, [cid, r]);
		await q("SET CONSTRAINTS ALL IMMEDIATE");
		assert.equal((await q(`SELECT "openRevisionId" o FROM "ReportCard" WHERE id=$1`, [cid])).rows[0].o, r);
	});

	it("rejects a pointer to a revision of another card (composite foreign key)", async () => {
		const a = await card(); const b = await card(); const rb = await revision(b, 1);
		await rejects(`UPDATE "ReportCard" SET "openRevisionId" = $2 WHERE id = $1`, [a, rb], "23503");
		await rejects(`UPDATE "ReportCard" SET "releasedRevisionId" = $2 WHERE id = $1`, [a, rb], "23503");
	});

	it("rejects an action whose revision belongs to another card", async () => {
		const a = await card(); const b = await card(); const rb = await revision(b, 1);
		await rejects(`INSERT INTO "ReportCardAction"(id,"reportCardId","revisionId",action) VALUES ($1,$2,$3,'generate')`, [randomUUID(), a, rb], "23503");
	});

	it("allows only one released revision per card", async () => {
		const cid = await card();
		await revision(cid, 1, "released", { origin: "backfill" });
		await rejects(`INSERT INTO "ReportCardRevision"(id,"reportCardId","revisionNumber",status,origin,snapshot) VALUES ($1,$2,2,'released','backfill','{}')`, [randomUUID(), cid], "23505");
	});

	it("allows only one open revision per card (draft, submitted, under_review, approved count as open)", async () => {
		const cid = await card(); await revision(cid, 1);
		await rejects(`INSERT INTO "ReportCardRevision"(id,"reportCardId","revisionNumber",status,origin,snapshot) VALUES ($1,$2,2,'draft','generated','{}')`, [randomUUID(), cid], "23505");
		const other = await card(); const r = await revision(other, 1);
		await setStatus(r, "submitted");
		await rejects(`INSERT INTO "ReportCardRevision"(id,"reportCardId","revisionNumber",status,origin,snapshot) VALUES ($1,$2,2,'draft','amendment','{}')`, [randomUUID(), other], "23505");
	});

	it("a returned revision is frozen history outside the open set: the correction is a new revision beside it, and the returned one has no way out", async () => {
		const cid = await card(); const r = await revision(cid, 1);
		await q(`UPDATE "ReportCard" SET "openRevisionId" = $2 WHERE id = $1`, [cid, r]);
		await setStatus(r, "submitted", `, "contentHash" = 'h1', "submittedAt" = now(), "submittedById" = 'u'`);
		await setStatus(r, "returned");
		await rejects("SET CONSTRAINTS ALL IMMEDIATE", [], "23514");
		await q("SET CONSTRAINTS ALL DEFERRED");
		await q(`UPDATE "ReportCard" SET "openRevisionId" = NULL WHERE id = $1`, [cid]);
		const next = randomUUID();
		await q(`INSERT INTO "ReportCardRevision"(id,"reportCardId","revisionNumber",status,origin,"basedOnRevisionId",snapshot) VALUES ($1,$2,2,'draft','correction',$3,'{}')`, [next, cid, r]);
		await q(`UPDATE "ReportCard" SET "openRevisionId" = $2 WHERE id = $1`, [cid, next]);
		await q("SET CONSTRAINTS ALL IMMEDIATE");
		for (const to of ["draft", "submitted", "under_review", "approved", "released", "replaced", "discarded"]) {
			await rejects(`UPDATE "ReportCardRevision" SET status = '${to}' WHERE id = $1`, [r], "23514");
		}
		await rejects(`UPDATE "ReportCardRevision" SET "teacherRemark" = 'sneaky' WHERE id = $1`, [r], "23001");
		await rejects(`UPDATE "ReportCardRevision" SET "contentHash" = 'other' WHERE id = $1`, [r], "23001");
		const row = (await q(`SELECT status, "contentHash" h FROM "ReportCardRevision" WHERE id = $1`, [r])).rows[0];
		assert.deepEqual([row.status, row.h], ["returned", "h1"]);
	});

	it("an approved revision can move to returned (stale return) and then has no way out; released still cannot return", async () => {
		const rel = await card(); const x = await revision(rel, 1, "released", { origin: "backfill" });
		await q(`UPDATE "ReportCard" SET "releasedRevisionId" = $2 WHERE id = $1`, [rel, x]);
		const cid = await card(); const r = await revision(cid, 1);
		await q(`UPDATE "ReportCard" SET "openRevisionId" = $2 WHERE id = $1`, [cid, r]);
		await setStatus(r, "submitted", `, "contentHash" = 'h', "submittedAt" = now(), "submittedById" = 'u'`);
		await setStatus(r, "under_review"); await setStatus(r, "approved", `, "approvedAt" = now(), "approvedById" = 'v'`);
		await q("SET CONSTRAINTS ALL DEFERRED");
		await setStatus(r, "returned");
		await q(`UPDATE "ReportCard" SET "openRevisionId" = NULL WHERE id = $1`, [cid]);
		await q("SET CONSTRAINTS ALL IMMEDIATE");
		const row = (await q(`SELECT status, "approvedById" a, "contentHash" h FROM "ReportCardRevision" WHERE id = $1`, [r])).rows[0];
		assert.deepEqual([row.status, row.a, row.h], ["returned", "v", "h"]);
		for (const to of ["draft", "submitted", "under_review", "approved", "released", "replaced"]) await rejects(`UPDATE "ReportCardRevision" SET status = '${to}' WHERE id = $1`, [r], "23514");
		await rejects(`UPDATE "ReportCardRevision" SET status = 'returned' WHERE id = $1`, [x], "23514");
	});

	it("reassignment rows: a reassign refers to a claim of the same revision and a paired claim refers to a reassign, both only while under review, once each", async () => {
		const open = async () => {
			const cid = await card(); const r = await revision(cid, 1);
			await q(`UPDATE "ReportCard" SET "openRevisionId" = $2 WHERE id = $1`, [cid, r]);
			await setStatus(r, "submitted", `, "contentHash" = 'h', "submittedAt" = now(), "submittedById" = 'u'`);
			await setStatus(r, "under_review");
			return { cid, r, claim: await action(cid, r, "claim") };
		};
		const { cid, r, claim } = await open();
		await rejects(`INSERT INTO "ReportCardAction"(id,"reportCardId","revisionId",action) VALUES ($1,$2,$3,'reassign')`, [randomUUID(), cid, r], "23514");
		const gen = await action(cid, r, "generate");
		await rejects(`INSERT INTO "ReportCardAction"(id,"reportCardId","revisionId",action,"refersToActionId") VALUES ($1,$2,$3,'reassign',$4)`, [randomUUID(), cid, r, gen], "23514");
		const other = await open();
		await rejects(`INSERT INTO "ReportCardAction"(id,"reportCardId","revisionId",action,"refersToActionId") VALUES ($1,$2,$3,'reassign',$4)`, [randomUUID(), cid, r, other.claim], "23514");
		const re = await action(cid, r, "reassign", claim);
		await rejects(`INSERT INTO "ReportCardAction"(id,"reportCardId","revisionId",action,"refersToActionId") VALUES ($1,$2,$3,'reassign',$4)`, [randomUUID(), cid, r, claim], "23505");
		await rejects(`INSERT INTO "ReportCardAction"(id,"reportCardId","revisionId",action,"refersToActionId") VALUES ($1,$2,$3,'claim',$4)`, [randomUUID(), cid, r, gen], "23514");
		await rejects(`INSERT INTO "ReportCardAction"(id,"reportCardId","revisionId",action,"refersToActionId") VALUES ($1,$2,$3,'claim',$4)`, [randomUUID(), cid, r, other.claim], "23514");
		const paired = await action(cid, r, "claim", re);
		await rejects(`INSERT INTO "ReportCardAction"(id,"reportCardId","revisionId",action,"refersToActionId") VALUES ($1,$2,$3,'claim',$4)`, [randomUUID(), cid, r, re], "23505");
		await rejects(`UPDATE "ReportCardAction" SET "actorId" = 'x' WHERE id = $1`, [paired], "23001");
		await rejects(`DELETE FROM "ReportCardAction" WHERE id = $1`, [re], "23001");
		await setStatus(r, "approved", `, "approvedAt" = now(), "approvedById" = 'v'`);
		const lateRe = await q("SAVEPOINT late").then(() => q(`INSERT INTO "ReportCardAction"(id,"reportCardId","revisionId",action,"refersToActionId") VALUES ($1,$2,$3,'reassign',$4)`, [randomUUID(), cid, r, paired])).then(() => "inserted", async (e: any) => { await q("ROLLBACK TO SAVEPOINT late"); return e.code; });
		assert.equal(lateRe, "23514", "no reassignment once the revision is approved");
	});

	it("a second open revision is still refused while a submitted, under review or approved revision exists", async () => {
		for (const to of ["submitted", "under_review", "approved"]) {
			const cid = await card(); const r = await revision(cid, 1);
			await q(`UPDATE "ReportCard" SET "openRevisionId" = $2 WHERE id = $1`, [cid, r]);
			await setStatus(r, "submitted", `, "contentHash" = 'h', "submittedAt" = now(), "submittedById" = 'u'`);
			if (to !== "submitted") await setStatus(r, "under_review");
			if (to === "approved") await setStatus(r, "approved", `, "approvedAt" = now(), "approvedById" = 'u'`);
			await rejects(`INSERT INTO "ReportCardRevision"(id,"reportCardId","revisionNumber",status,origin,snapshot) VALUES ($1,$2,2,'draft','correction','{}')`, [randomUUID(), cid], "23505");
		}
	});

	it("recalling a submitted revision (submitted -> draft) may clear contentHash; no other way to change a frozen hash", async () => {
		const cid = await card(); const r = await revision(cid, 1);
		await q(`UPDATE "ReportCard" SET "openRevisionId" = $2 WHERE id = $1`, [cid, r]);
		await setStatus(r, "submitted", `, "contentHash" = 'h1', "submittedAt" = now(), "submittedById" = 'u'`);
		await rejects(`UPDATE "ReportCardRevision" SET status = 'draft', "teacherRemark" = 'sneaky' WHERE id = $1`, [r], "23001");
		await rejects(`UPDATE "ReportCardRevision" SET status = 'draft', "contentHash" = 'other' WHERE id = $1`, [r], "23001");
		await setStatus(r, "draft", `, "contentHash" = NULL`);
		await q(`UPDATE "ReportCardRevision" SET "teacherRemark" = 'edited after recall' WHERE id = $1`, [r]);
		await setStatus(r, "submitted", `, "contentHash" = 'h2', "submittedAt" = now(), "submittedById" = 'u2'`);
		await q("SET CONSTRAINTS ALL IMMEDIATE");
		const row = (await q(`SELECT status, "teacherRemark" t, "contentHash" h FROM "ReportCardRevision" WHERE id = $1`, [r])).rows[0];
		assert.deepEqual([row.status, row.t, row.h], ["submitted", "edited after recall", "h2"]);
		await rejects(`UPDATE "ReportCardRevision" SET status = 'under_review', "contentHash" = 'x' WHERE id = $1`, [r], "23001");
	});

	it("rejects UPDATE, DELETE and TRUNCATE on actions and releases", async () => {
		const cid = await card(); const r = await revision(cid, 1); const a = await action(cid, r);
		await rejects(`UPDATE "ReportCardAction" SET reason = 'edited' WHERE id = $1`, [a], "23001");
		await rejects(`DELETE FROM "ReportCardAction" WHERE id = $1`, [a], "23001");
		await rejects(`TRUNCATE "ReportCardAction"`, [], "23001");
		const rel = randomUUID();
		await q(`INSERT INTO "ReportRelease"(id,"classId","termId",policy) VALUES ($1,'c',$2,'all_required')`, [rel, randomUUID()]);
		await rejects(`UPDATE "ReportRelease" SET mode = 'scheduled' WHERE id = $1`, [rel], "23001");
		await rejects(`DELETE FROM "ReportRelease" WHERE id = $1`, [rel], "23001");
	});

	it("an invalidation must name an approval of the same revision and never edits the approval", async () => {
		const cid = await card(); const r = await revision(cid, 1); const other = await card(); const ro = await revision(other, 1);
		const gen = await action(cid, r, "generate"); const appr = await action(cid, r, "approve"); const otherAppr = await action(other, ro, "approve");
		await rejects(`INSERT INTO "ReportCardAction"(id,"reportCardId","revisionId",action) VALUES ($1,$2,$3,'invalidate')`, [randomUUID(), cid, r], "23514");
		await rejects(`INSERT INTO "ReportCardAction"(id,"reportCardId","revisionId",action,"refersToActionId") VALUES ($1,$2,$3,'invalidate',$4)`, [randomUUID(), cid, r, gen], "23514");
		await rejects(`INSERT INTO "ReportCardAction"(id,"reportCardId","revisionId",action,"refersToActionId") VALUES ($1,$2,$3,'invalidate',$4)`, [randomUUID(), cid, r, otherAppr], "23514");
		await action(cid, r, "invalidate", appr);
		assert.equal((await q(`SELECT count(*)::int n FROM "ReportCardAction" WHERE "revisionId" = $1`, [r])).rows[0].n, 3);
	});

	it("a draft's content can change; a non-draft's content cannot", async () => {
		const cid = await card(); const r = await revision(cid, 1);
		await q(`UPDATE "ReportCardRevision" SET snapshot = '{"b":2}', "teacherRemark" = 'edited' WHERE id = $1`, [r]);
		await setStatus(r, "submitted", `, "submittedAt" = now()`);
		for (const set of [`snapshot = '{"c":3}'`, `"teacherRemark" = 'x'`, `"principalRemark" = 'x'`, `"totalScore" = 1`, `position = 1`, `"contentHash" = 'h'`, `"sourceFingerprint" = ARRAY['x']`, `"templateVersionId" = 't'`, `"amendmentReason" = 'r'`]) {
			await rejects(`UPDATE "ReportCardRevision" SET ${set} WHERE id = $1`, [r], "23001");
		}
	});

	it("history cannot be rewritten: no delete, no identity change, no unlisted status moves, no stray stamps", async () => {
		const cid = await card(); const r = await revision(cid, 1);
		await setStatus(r, "submitted", `, "submittedAt" = now()`);
		await rejects(`DELETE FROM "ReportCardRevision" WHERE id = $1`, [r], "23001");
		await rejects(`UPDATE "ReportCardRevision" SET "revisionNumber" = 9 WHERE id = $1`, [r], "23001");
		await rejects(`UPDATE "ReportCardRevision" SET origin = 'amendment' WHERE id = $1`, [r], "23001");
		await rejects(`UPDATE "ReportCardRevision" SET status = 'released' WHERE id = $1`, [r], "23514");
		await rejects(`UPDATE "ReportCardRevision" SET "withdrawnAt" = now() WHERE id = $1`, [r], "23001");
		await rejects(`INSERT INTO "ReportCardRevision"(id,"reportCardId","revisionNumber",status,origin,snapshot) VALUES ($1,$2,2,'approved','generated','{}')`, [randomUUID(), await card()], "23514");
	});

	it("a released revision moves only to superseded or withdrawn, stamping only its own columns", async () => {
		const cid = await card(); const r = await revision(cid, 1, "released", { origin: "backfill" });
		await rejects(`UPDATE "ReportCardRevision" SET status = 'draft' WHERE id = $1`, [r], "23514");
		await rejects(`UPDATE "ReportCardRevision" SET status = 'superseded', "withdrawnAt" = now() WHERE id = $1`, [r], "23001");
		await setStatus(r, "withdrawn", `, "withdrawnAt" = now(), "withdrawReason" = 'wrong class'`);
		await rejects(`UPDATE "ReportCardRevision" SET status = 'released' WHERE id = $1`, [r], "23514");
	});

	it("deferred constraints: a release may move statuses and pointers in any order, but commit needs them to agree", async () => {
		const cid = await card(); const r1 = await revision(cid, 1);
		await q(`UPDATE "ReportCard" SET "openRevisionId" = $2 WHERE id = $1`, [cid, r1]);
		await q("COMMIT"); await q("BEGIN");
		await setStatus(r1, "submitted", `, "submittedAt" = now(), "contentHash" = 'h'`);
		await setStatus(r1, "under_review");
		await setStatus(r1, "approved", `, "approvedAt" = now(), "approvedById" = 'u1'`);
		await action(cid, r1, "approve");
		await setStatus(r1, "released", `, "releasedAt" = now()`);                      // status first: pointers are stale until commit
		await q(`UPDATE "ReportCard" SET "openRevisionId" = NULL, "releasedRevisionId" = $2 WHERE id = $1`, [cid, r1]);
		await q("COMMIT"); await q("BEGIN");
		assert.equal((await q(`SELECT "releasedRevisionId" r, "openRevisionId" o FROM "ReportCard" WHERE id=$1`, [cid])).rows[0].r, r1);
	});

	it("deferred constraints: incoherent pointer/status combinations fail at commit", async () => {
		const cid = await card(); const r1 = await revision(cid, 1);
		// a draft exists but the card does not point at it
		await assert.rejects(q("COMMIT"), /openRevisionId must name its open revision/);
		await q("BEGIN");
		const c2 = await card(); const r2 = await revision(c2, 1, "released", { origin: "backfill" });
		// a released revision exists but releasedRevisionId is empty
		await assert.rejects(q("COMMIT"), /releasedRevisionId must name its released revision/);
		await q("BEGIN");
		const c3 = await card(); const r3 = await revision(c3, 1);
		// pointer at a draft in the released slot
		await q(`UPDATE "ReportCard" SET "releasedRevisionId" = $2, "openRevisionId" = $2 WHERE id = $1`, [c3, r3]);
		await assert.rejects(q("COMMIT"), /must name its released revision/);
		await q("BEGIN");
		void r1; void r2;
	});

	it("a pointer to a withdrawn revision fails at commit", async () => {
		const cid = await card(); const r = await revision(cid, 1, "released", { origin: "backfill" });
		await q(`UPDATE "ReportCard" SET "releasedRevisionId" = $2 WHERE id = $1`, [cid, r]);
		await q("COMMIT"); await q("BEGIN");
		await setStatus(r, "withdrawn", `, "withdrawnAt" = now()`);
		await assert.rejects(q("COMMIT"), /releasedRevisionId must name its released revision/);
		await q("BEGIN");
	});

	it("a restricted pointer blocks deleting the card or its pointed revision", async () => {
		const cid = await card(); const r = await revision(cid, 1);
		await q(`UPDATE "ReportCard" SET "openRevisionId" = $2 WHERE id = $1`, [cid, r]);
		await rejects(`DELETE FROM "ReportCard" WHERE id = $1`, [cid], "23503");
	});

	it("approved-only release: draft never reaches released, and approved needs an effective approve action", async () => {
		const toApproved = async (n = 1) => {
			const cid = await card(); const r = await revision(cid, n);
			await setStatus(r, "submitted", `, "submittedAt" = now(), "contentHash" = 'h'`);
			await setStatus(r, "under_review");
			await setStatus(r, "approved", `, "approvedAt" = now(), "approvedById" = 'u1'`);
			return { cid, r };
		};
		const cd = await card(); const rd = await revision(cd, 1);
		await rejects(`UPDATE "ReportCardRevision" SET status = 'released', "releasedAt" = now() WHERE id = $1`, [rd], "23514");
		const none = await toApproved();
		await rejects(`UPDATE "ReportCardRevision" SET status = 'released', "releasedAt" = now() WHERE id = $1`, [none.r], /without an effective approval/);
		const inv = await toApproved();
		const ap = await action(inv.cid, inv.r, "approve");
		await action(inv.cid, inv.r, "invalidate", ap);
		await rejects(`UPDATE "ReportCardRevision" SET status = 'released', "releasedAt" = now() WHERE id = $1`, [inv.r], /without an effective approval/);
		const ok = await toApproved();
		await action(ok.cid, ok.r, "approve");
		await setStatus(ok.r, "released", `, "releasedAt" = now()`);
		assert.equal((await q(`SELECT status FROM "ReportCardRevision" WHERE id=$1`, [ok.r])).rows[0].status, "released");
	});

	it("leaving draft freezes content in the same UPDATE: only the contentHash may be stamped", async () => {
		for (const to of ["submitted", "discarded"]) {
			const cid = await card(); const r = await revision(cid, 1);
			for (const set of [`snapshot = '{"sneaked":true}'`, `"teacherRemark" = 'sneaked'`, `"principalRemark" = 'x'`, `"totalScore" = 99`, `"averageScore" = 99`, `position = 1`, `"totalStudents" = 9`, `"sourceFingerprint" = ARRAY['x']`, `"templateVersionId" = 't'`, `"brandingSnapshotId" = 'b'`, `"incompleteOverride" = true`, `"missingSubjects" = '[]'`, `"amendmentReason" = 'x'`]) {
				await rejects(`UPDATE "ReportCardRevision" SET status = '${to}', ${set} WHERE id = $1`, [r], "23001");
			}
			assert.equal((await q(`SELECT status, "teacherRemark" t FROM "ReportCardRevision" WHERE id=$1`, [r])).rows[0].t, "first");
		}
		const cid = await card(); const r = await revision(cid, 1);
		await q(`UPDATE "ReportCardRevision" SET status = 'submitted', "submittedAt" = now(), "contentHash" = 'abc' WHERE id = $1`, [r]);
		assert.equal((await q(`SELECT "contentHash" h FROM "ReportCardRevision" WHERE id=$1`, [r])).rows[0].h, "abc");
		await rejects(`UPDATE "ReportCardRevision" SET "contentHash" = 'other' WHERE id = $1`, [r], "23001");
		await rejects(`UPDATE "ReportCardRevision" SET status = 'under_review', "contentHash" = 'other' WHERE id = $1`, [r], "23001");
	});

	it("a draft moving on may stamp only its own status columns", async () => {
		const cid = await card(); const r = await revision(cid, 1);
		await rejects(`UPDATE "ReportCardRevision" SET status = 'submitted', "releasedAt" = now() WHERE id = $1`, [r], "23001");
		await rejects(`UPDATE "ReportCardRevision" SET status = 'submitted', "withdrawnAt" = now() WHERE id = $1`, [r], "23001");
		await rejects(`UPDATE "ReportCardRevision" SET status = 'approved' WHERE id = $1`, [r], "23514");
	});

	it("a draft that stays a draft cannot receive approval, release or withdrawal metadata", async () => {
		const cid = await card(); const r = await revision(cid, 1);
		const rel = randomUUID();
		await q(`INSERT INTO "ReportRelease"(id,"classId","termId",policy) VALUES ($1,'c',$2,'all_required')`, [rel, randomUUID()]);
		for (const set of [
			`"approvedById" = 'u1'`, `"approvedAt" = now()`, `"approvedById" = 'u1', "approvedAt" = now()`,
			`"releasedById" = 'u1'`, `"releasedAt" = now()`, `"releaseId" = '${rel}'`, `"releasedById" = 'u1', "releasedAt" = now(), "releaseId" = '${rel}'`,
			`"withdrawnById" = 'u1'`, `"withdrawnAt" = now()`, `"withdrawReason" = 'why'`, `"withdrawnById" = 'u1', "withdrawnAt" = now(), "withdrawReason" = 'why'`,
			`"submittedById" = 'u1'`, `"submittedAt" = now()`, `"supersededAt" = now()`,
		]) {
			await rejects(`UPDATE "ReportCardRevision" SET ${set} WHERE id = $1`, [r], "23001");
		}
		await rejects(`UPDATE "ReportCardRevision" SET "teacherRemark" = 'edited', "approvedAt" = now() WHERE id = $1`, [r], "23001");      // an edit cannot carry it in
		const row = (await q(`SELECT "approvedAt", "releasedAt", "withdrawnAt", "releaseId", "teacherRemark" t FROM "ReportCardRevision" WHERE id = $1`, [r])).rows[0];
		assert.deepEqual([row.approvedAt, row.releasedAt, row.withdrawnAt, row.releaseId, row.t], [null, null, null, null, "first"]);
	});

	it("a revision cannot be inserted with metadata of a transition it has not made", async () => {
		const cid = await card(); const rel = randomUUID();
		await q(`INSERT INTO "ReportRelease"(id,"classId","termId",policy) VALUES ($1,'c',$2,'all_required')`, [rel, randomUUID()]);
		const insert = (status: string, origin: string, col: string, val: string) =>
			q(`INSERT INTO "ReportCardRevision"(id,"reportCardId","revisionNumber",status,origin,snapshot,${col}) VALUES ($1,$2,1,$3,$4,'{}',${val})`, [randomUUID(), cid, status, origin]);
		const premature: Array<[string, string]> = [
			[`"approvedById"`, `'u1'`], [`"approvedAt"`, `now()`], [`"releasedById"`, `'u1'`], [`"releasedAt"`, `now()`], [`"releaseId"`, `'${rel}'`],
			[`"withdrawnById"`, `'u1'`], [`"withdrawnAt"`, `now()`], [`"withdrawReason"`, `'why'`], [`"submittedById"`, `'u1'`], [`"submittedAt"`, `now()`], [`"supersededAt"`, `now()`],
		];
		for (const [col, val] of premature) {
			await rejects(`INSERT INTO "ReportCardRevision"(id,"reportCardId","revisionNumber",status,origin,snapshot,${col}) VALUES ($1,$2,1,'draft','generated','{}',${val})`, [randomUUID(), cid], "23001");
		}
		for (const [col, val] of premature.filter(([c]) => !/released|releaseId/.test(c))) {
			await rejects(`INSERT INTO "ReportCardRevision"(id,"reportCardId","revisionNumber",status,origin,snapshot,${col}) VALUES ($1,$2,1,'released','backfill','{}',${val})`, [randomUUID(), cid], "23001");
		}
		await insert("released", "backfill", `"releasedAt"`, "now()");                      // the one legitimate history insert still works
		void insert;
	});

	it("a draft can still be edited repeatedly, then submitted with its own stamps and contentHash", async () => {
		const cid = await card(); const r = await revision(cid, 1);
		await q(`UPDATE "ReportCardRevision" SET snapshot = '{"v":2}', "teacherRemark" = 'two', "totalScore" = 10, "contentHash" = 'draft-hash' WHERE id = $1`, [r]);
		await q(`UPDATE "ReportCardRevision" SET "principalRemark" = 'good', position = 3, "updatedAt" = now() WHERE id = $1`, [r]);
		await q(`UPDATE "ReportCardRevision" SET status = 'submitted', "submittedById" = 'u1', "submittedAt" = now(), "contentHash" = 'final' WHERE id = $1`, [r]);
		const row = (await q(`SELECT status, "teacherRemark" t, "contentHash" h, "submittedById" s FROM "ReportCardRevision" WHERE id = $1`, [r])).rows[0];
		assert.deepEqual([row.status, row.t, row.h, row.s], ["submitted", "two", "final", "u1"]);
	});

	it("basedOnRevisionId must name a revision of the same card", async () => {
		const a = await card(); const b = await card(); const ra = await revision(a, 1, "released", { origin: "backfill" }); const rb = await revision(b, 1);
		await rejects(`INSERT INTO "ReportCardRevision"(id,"reportCardId","revisionNumber",status,origin,snapshot,"basedOnRevisionId") VALUES ($1,$2,2,'draft','amendment','{}',$3)`, [randomUUID(), a, rb], "23503");
		const draftCard = await card(); const draft = await revision(draftCard, 1);
		await rejects(`UPDATE "ReportCardRevision" SET "basedOnRevisionId" = $2 WHERE id = $1`, [draft, rb], "23001");     // fixed at creation, even on a draft
		const self = randomUUID();
		await rejects(`INSERT INTO "ReportCardRevision"(id,"reportCardId","revisionNumber",status,origin,snapshot,"basedOnRevisionId") VALUES ($1,$2,2,'draft','amendment','{}',$1)`, [self, await card()], "23514");
		void ra;
		const own = await card(); const r1 = await revision(own, 1, "released", { origin: "backfill" });
		await q(`INSERT INTO "ReportCardRevision"(id,"reportCardId","revisionNumber",status,origin,snapshot,"basedOnRevisionId") VALUES ($1,$2,2,'draft','amendment','{}',$3)`, [randomUUID(), own, r1]);
		await rejects(`DELETE FROM "ReportCard" WHERE id = $1`, [own], "23503");
	});

	it("a release record's policy can only be all_required", async () => {
		const ok = randomUUID();
		await q(`INSERT INTO "ReportRelease"(id,"classId","termId",policy) VALUES ($1,'c',$2,'all_required')`, [ok, randomUUID()]);
		for (const policy of ["partial_cards", "partial_class", "anything"]) {
			await rejects(`INSERT INTO "ReportRelease"(id,"classId","termId",policy) VALUES ($1,'c',$2,$3)`, [randomUUID(), randomUUID(), policy], "23514");
		}
	});

	it("the PD-10 school setting defaults to flag_outdated and accepts only its two values", async () => {
		await q(`INSERT INTO "SchoolSettings"(id,"updatedAt") VALUES ('s1', now())`);
		assert.equal((await q(`SELECT "reportReopenPolicy" p FROM "SchoolSettings" WHERE id='s1'`)).rows[0].p, "flag_outdated");
		await q(`UPDATE "SchoolSettings" SET "reportReopenPolicy" = 'withdraw' WHERE id='s1'`);
		await rejects(`UPDATE "SchoolSettings" SET "reportReopenPolicy" = 'delete_all' WHERE id='s1'`, [], "23514");
	});
});
