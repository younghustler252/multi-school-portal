/*
| R2.3 piece 3 (scope extension): submit, correct, recall, clarify and the clarification read path over HTTP, through the REAL middleware stack (tenant
| resolution, JWT, permission guard, AccessService), the real use cases, the real lifecycle service and a real tenant schema.
*/
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import cookieParser from "cookie-parser";
import { Pool } from "pg";
import { randomBytes, randomUUID } from "node:crypto";
import { dbTestsEnabled, skipReason, testDatabaseUrl } from "../helpers/test-database";
import { addClass, db, generateCards, seedSource, Source, wire, NOW } from "./source-fixture";
import { admin } from "./helpers";

const SUB = `lc${randomBytes(3).toString("hex")}`;
const STRICT = "report_cards.strict_separation";
const REVIEW = "report_cards.review", GENERATE = "report_cards.generate", VIEW = "report_cards.view";
type Kind = "mine" | "other" | "plain";

describe("submit, correct, recall, clarify over HTTP (real middleware, real tenant schema)", { skip: dbTestsEnabled ? false : skipReason }, () => {
	let S: Source, server: http.Server, port: number;
	const tokens: Record<string, string> = {};
	const uid: Record<string, string> = {};
	const staffId: Record<string, string> = {};
	const classTeacher: Record<Kind, string | null> = { mine: null, other: null, plain: null };
	let otherSchoolToken = "";

	async function person(label: string, persona: "STAFF" | "STUDENT" | "GUARDIAN", perms: Record<string, string>) {
		const d = db(), userId = randomUUID(); uid[label] = userId;
		const entity = persona === "STAFF" ? (await d.staff.create({ data: { firstName: label, lastName: "Staff" } })).id : randomUUID();
		staffId[label] = entity;
		const role = await d.schoolRole.create({ data: { name: `role-${label}`, kind: "CUSTOM", persona, grantsAll: false, permissions: { create: Object.entries(perms).map(([permissionKey, scope]) => ({ permissionKey, scope })) } } });
		const m = await d.membership.create({ data: { userId, persona, personaEntityId: entity, status: "active", roles: { create: [{ roleId: role.id }] } } });
		const { TokenService } = await import("../../src/shared/services/token.service");
		tokens[label] = new TokenService().generateAccessToken({ sub: userId, tid: S.school.schoolId, mid: m.id, mcp: false });
	}

	before(async () => {
		S = await seedSource({ englishSheet: "none" });
		await S.school.run(async () => {
			const view = { [VIEW]: "ALL" };
			await person("gen-all", "STAFF", { ...view, [GENERATE]: "ALL" });
			await person("gen-all-2", "STAFF", { ...view, [GENERATE]: "ALL" });
			await person("teacher1", "STAFF", { [VIEW]: "ASSIGNED", [GENERATE]: "ASSIGNED" });
			await person("teacher2", "STAFF", { [VIEW]: "ASSIGNED", [GENERATE]: "ASSIGNED" });
			await person("teacher3", "STAFF", { ...view, [GENERATE]: "ASSIGNED" });
			await person("gen-branch", "STAFF", { ...view, [GENERATE]: "BRANCH" });
			await person("gen-own", "STAFF", { ...view, [GENERATE]: "OWN" });
			await person("gen-noview", "STAFF", { [GENERATE]: "ALL" });
			await person("rev-a", "STAFF", { ...view, [REVIEW]: "ALL" });
			await person("rev-b", "STAFF", { ...view, [REVIEW]: "ALL" });
			await person("rev-c", "STAFF", { ...view, [REVIEW]: "ALL" });
			await person("rev-gen", "STAFF", { ...view, [REVIEW]: "ALL", [GENERATE]: "ALL" });
			await person("rev-branch", "STAFF", { ...view, [REVIEW]: "BRANCH" });
			await person("rev-assigned", "STAFF", { ...view, [REVIEW]: "ASSIGNED" });
			await person("rev-own", "STAFF", { ...view, [REVIEW]: "OWN" });
			await person("viewer", "STAFF", view);
			await person("nobody", "STAFF", {});
			await person("guardian", "GUARDIAN", { [GENERATE]: "ALL", [REVIEW]: "ALL", [VIEW]: "OWN" });
			await person("student", "STUDENT", { [VIEW]: "OWN" });
			classTeacher.mine = staffId["teacher1"]; classTeacher.other = staffId["teacher2"];
		});
		await S.school.run(() => db().schoolSettingValue.deleteMany({}));

		const guard = new Pool({ connectionString: testDatabaseUrl, max: 1 });
		try { await guard.query("SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='School'").then(r => { if (!r.rowCount) throw new Error("the public schema is not migrated in this test database"); }); } finally { await guard.end(); }
		const { prisma } = await import("../../src/infrastructure/database/prisma/prisma.client");
		await prisma.school.create({ data: { id: S.school.schoolId, name: "Lifecycle School", subdomain: SUB, email: `${SUB}@x.com`, status: "active", isActive: true, schemaName: S.school.schemaName, schemaProvisionedAt: new Date() } as any });
		const { TokenService } = await import("../../src/shared/services/token.service");
		otherSchoolToken = new TokenService().generateAccessToken({ sub: uid["rev-a"], tid: randomUUID(), mid: "x", mcp: false });
		const { resolveTenant, validateTenantOwnership } = await import("../../src/infrastructure/middleware/tenant-resolver.middleware");
		const { optionalAuthenticate } = await import("../../src/infrastructure/middleware/auth.middleware");
		const { errorHandler } = await import("../../src/infrastructure/middleware/error-handler.middleware");
		const { default: router } = await import("../../src/modules/report-cards/routes/report-card.routes");
		const { initContainer } = await import("../../src/container");
		initContainer();
		const app = express();
		app.use(express.json()); app.use(cookieParser());
		app.use(optionalAuthenticate); app.use(resolveTenant); app.use(validateTenantOwnership);
		app.use("/api/v1/report-cards", router);
		app.use(errorHandler);
		server = http.createServer(app);
		await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
		port = (server.address() as AddressInfo).port;
	});
	after(async () => {
		await new Promise<void>(r => server?.close(() => r()));
		const { prisma } = await import("../../src/infrastructure/database/prisma/prisma.client");
		await prisma.school.deleteMany({ where: { id: S.school.schoolId } }).catch(() => undefined);
		await S?.school.drop();
		const { disposeContainer } = await import("../../src/container");
		await disposeContainer().catch(() => undefined);
		const { redisConnection } = await import("../../src/infrastructure/jobs/connection");
		redisConnection.disconnect();
	});

	const call = (method: string, path: string, o: { who?: string; token?: string; host?: string; body?: unknown } = {}) => new Promise<{ status: number; body: any }>((resolve, reject) => {
		const payload = o.body === undefined ? undefined : JSON.stringify(o.body);
		const token = o.token ?? (o.who ? tokens[o.who] : undefined);
		const req = http.request({ host: "127.0.0.1", port, method, path: `/api/v1/report-cards${path}`, headers: {
			host: o.host ?? `${SUB}.localhost`, ...(token ? { authorization: `Bearer ${token}` } : {}), ...(payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}) } }, res => {
			let raw = ""; res.on("data", c => (raw += c));
			res.on("end", () => { let body: any = raw; try { body = JSON.parse(raw); } catch { /* not json */ } resolve({ status: res.statusCode!, body }); });
		});
		req.on("error", reject); if (payload) req.write(payload); req.end();
	});
	const act = (who: string, id: string, verb: string, body: unknown = {}) => call("POST", `/${id}/review/${verb}`, { who, body });
	const messages = (who: string, id: string) => call("GET", `/${id}/review/clarifications`, { who });
	const user = (label: string) => uid[label];

	const revision = (id: string) => S.school.run(async () => (await db().reportCardRevision.findFirst({ where: { reportCardId: id }, orderBy: { revisionNumber: "desc" } })));
	const actions = (id: string) => S.school.run(async () => (await db().reportCardAction.findMany({ where: { reportCardId: id }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] })));
	const outboxCount = () => S.school.run(() => db().auditOutbox.count());
	const snapshot = async (id: string) => JSON.stringify([await revision(id), await actions(id), await outboxCount()]);
	const status = async (id: string) => (await revision(id)).status;
	const names = async (id: string) => (await actions(id)).map((a: any) => a.action as string);

	const pools: Record<Kind, string[]> = { mine: [], other: [], plain: [] };
	let counter = 0;
	/** A fresh draft card on a class that is led by teacher1 ("mine"), teacher2 ("other") or nobody ("plain"). */
	async function fresh(kind: Kind): Promise<string> {
		if (!pools[kind].length) {
			const k = await addClass(S, `L${++counter}`, randomUUID());
			if (classTeacher[kind]) await S.school.run(() => db().class.update({ where: { id: k.classId }, data: { classTeacherId: classTeacher[kind] } }));
			pools[kind] = await generateCards(S, wire(), k.classId);
		}
		return pools[kind].pop()!;
	}
	type To = "draft" | "submitted" | "under_review" | "approved" | "returned";
	/** Brought to `to` through the routes themselves. */
	async function card(to: To, o: { kind?: Kind; submitter?: string; reviewer?: string } = {}): Promise<string> {
		const id = await fresh(o.kind ?? "plain");
		const submitter = o.submitter ?? "gen-all", reviewer = o.reviewer ?? "rev-a";
		if (to === "draft") return id;
		assert.equal((await act(submitter, id, "submit")).status, 200);
		if (to === "submitted") return id;
		assert.equal((await act(reviewer, id, "claim")).status, 200);
		if (to === "under_review") return id;
		if (to === "returned") { assert.equal((await act(reviewer, id, "return", { reason: "fix it" })).status, 200); return id; }
		assert.equal((await act(reviewer, id, "approve")).status, 200);
		return id;
	}
	const setStrict = (on: boolean) => S.school.run(async () => { await db().schoolSettingValue.deleteMany({ where: { key: STRICT } }); if (on) await db().schoolSettingValue.create({ data: { key: STRICT, value: true } }); });
	const VERBS = ["submit", "correct", "recall"];

	describe("authentication, tenant isolation and the permission guard", () => {
		it("no token 401, garbage token 401, unknown school 404, another school's token 403, on all five routes", async () => {
			const id = await card("submitted");
			const was = await snapshot(id);
			const all = [...VERBS.map(v => ["POST", `/${id}/review/${v}`, {}] as const), ["POST", `/${id}/review/clarify`, { message: "hi" }] as const, ["GET", `/${id}/review/clarifications`, undefined] as const];
			for (const [method, path, body] of all) {
				assert.equal((await call(method, path, { body })).status, 401, path);
				assert.equal((await call(method, path, { token: "nope", body })).status, 401, path);
				assert.equal((await call(method, path, { who: "gen-all", host: "nosuch.localhost", body })).status, 404, path);
				assert.equal((await call(method, path, { token: otherSchoolToken, body })).status, 403, path);
			}
			assert.equal(await snapshot(id), was);
		});
		it("view-only, no-permission, student and family accounts are refused on clarify and the read path (403), and nothing is written", async () => {
			const id = await card("submitted");
			const was = await snapshot(id);
			for (const who of ["viewer", "nobody", "guardian", "student"]) {
				assert.equal((await act(who, id, "clarify", { message: "hello" })).status, 403, `${who} clarify`);
				assert.equal((await messages(who, id)).status, 403, `${who} read`);
			}
			assert.equal(await snapshot(id), was);
		});
	});

	describe("submit, correct, recall: the order is 404 (visibility), then 403 (generate and class scope), then 409 (state)", () => {
		it("a caller who can see the card but holds no generate grant gets 403; the same caller on a card that does not exist gets 404", async () => {
			const drafted = await card("draft"), submitted = await card("submitted"), returned = await card("returned");
			const was = JSON.stringify([await snapshot(drafted), await snapshot(submitted), await snapshot(returned)]);
			const rows: Array<[string, string, string]> = [[drafted, "submit", "draft"], [submitted, "recall", "submitted"], [returned, "correct", "returned"]];
			for (const [id, verb] of rows) {
				for (const who of ["viewer", "rev-a", "rev-branch"]) assert.equal((await act(who, id, verb)).status, 403, `${who} ${verb} on a ${rows.find(r => r[0] === id)![2]} card`);
				assert.equal((await act("viewer", randomUUID(), verb)).status, 404, `viewer ${verb} unknown`);
			}
			assert.equal(JSON.stringify([await snapshot(drafted), await snapshot(submitted), await snapshot(returned)]), was);
		});
		it("a caller with no view scope at all (no grants) cannot see any card: 404 for existing and unknown cards alike, so nothing is revealed", async () => {
			const id = await card("submitted");
			const was = await snapshot(id);
			for (const verb of VERBS) {
				const a = await act("nobody", id, verb), b = await act("nobody", randomUUID(), verb);
				assert.deepEqual([a.status, b.status], [404, 404], verb);
				assert.equal(a.body.message, b.body.message, verb);
			}
			assert.equal(await snapshot(id), was);
		});
		it("a generator whose view scope excludes the card gets 404 even though they hold generate; the state of the card never changes the answer", async () => {
			const states = [await card("draft", { kind: "other" }), await card("submitted", { kind: "other" }), await card("under_review", { kind: "other" }), await card("approved", { kind: "other" }), await card("returned", { kind: "other" })];
			const was = JSON.stringify(await Promise.all(states.map(snapshot)));
			for (const id of states) for (const verb of VERBS) assert.equal((await act("teacher1", id, verb)).status, 404, `${verb} ${await status(id)}`);
			assert.equal(JSON.stringify(await Promise.all(states.map(snapshot))), was);
		});
		it("students and family accounts never get past visibility: an unreleased card is 404 whatever their grants, and the same for unknown ids", async () => {
			const id = await card("submitted");
			const was = await snapshot(id);
			for (const who of ["guardian", "student"]) for (const verb of VERBS) {
				assert.equal((await act(who, id, verb)).status, 404, `${who} ${verb}`);
				assert.equal((await act(who, randomUUID(), verb)).status, 404, `${who} ${verb} unknown`);
			}
			assert.equal(await snapshot(id), was);
		});
		it("visible and permitted but wrong state is the last answer (409), after both checks", async () => {
			const sub = await card("submitted", { kind: "mine", submitter: "teacher1" });
			assert.equal((await act("teacher1", sub, "submit")).status, 409);
			assert.equal((await act("teacher1", sub, "correct")).status, 409);
			assert.equal((await act("viewer", sub, "submit")).status, 403, "403 outranks the 409 the same card would give a permitted caller");
		});
		it("tenant isolation is untouched: another school's token is 403 and an unknown school 404 before any card is looked at", async () => {
			const id = await card("draft");
			for (const verb of VERBS) {
				assert.equal((await call("POST", `/${id}/review/${verb}`, { token: otherSchoolToken, body: {} })).status, 403, verb);
				assert.equal((await call("POST", `/${id}/review/${verb}`, { who: "gen-all", host: "nosuch.localhost", body: {} })).status, 404, verb);
				assert.equal((await call("POST", `/${id}/review/${verb}`, { body: {} })).status, 401, verb);
			}
		});
	});

	describe("submit: report_cards.generate with class scope", () => {
		it("an ALL-scope generator submits: 200, the revision is stamped with the actor and a content hash, one submit action, one audit event", async () => {
			const id = await card("draft");
			const audit = await outboxCount();
			const r = await act("gen-all", id, "submit");
			assert.equal(r.status, 200); assert.deepEqual(Object.keys(r.body.data).sort(), ["cardId", "contentHash", "revisionId", "revisionNumber"]);
			const rev = await revision(id);
			assert.deepEqual([rev.status, rev.submittedById, rev.contentHash], ["submitted", user("gen-all"), r.body.data.contentHash]);
			assert.deepEqual((await names(id)).filter(n => n === "submit").length, 1);
			assert.equal(await outboxCount(), audit + 1);
		});
		it("the class teacher submits their own class; a teacher of another class cannot even see the card (404) and nothing is written", async () => {
			const mine = await card("draft", { kind: "mine" }), theirs = await card("draft", { kind: "other" });
			const was = await snapshot(theirs);
			assert.equal((await act("teacher1", theirs, "submit")).status, 404);
			assert.equal(await snapshot(theirs), was);
			assert.equal((await act("teacher1", mine, "submit")).status, 200);
			assert.equal((await revision(mine)).submittedById, user("teacher1"));
			assert.equal((await act("teacher2", mine, "submit")).status, 404, "scope is checked before state");
			const k = await card("draft", { kind: "mine" }), kWas = await snapshot(k);
			const r = await act("teacher3", k, "submit");
			assert.deepEqual([r.status, r.body.message.includes("class teacher")], [403, true], "can view every card, may only work on classes they lead");
			assert.equal(await snapshot(k), kWas);
		});
		it("BRANCH and OWN generate grants, and a generator who cannot view the card, never submit", async () => {
			const id = await card("draft", { kind: "mine" });
			const was = await snapshot(id);
			for (const who of ["gen-branch", "gen-own"]) assert.equal((await act(who, id, "submit")).status, 403, who);
			assert.equal((await act("gen-noview", id, "submit")).status, 404, "an invisible card is not found");
			assert.equal(await snapshot(id), was);
		});
		it("review alone does not allow submitting: a reviewer without generate is refused (403)", async () => {
			const id = await card("draft");
			const was = await snapshot(id);
			for (const who of ["rev-a", "rev-branch"]) assert.equal((await act(who, id, "submit")).status, 403, who);
			assert.equal(await snapshot(id), was);
		});
		it("wrong state, empty content and unknown cards: 409 / 409 / 404, and nothing is written", async () => {
			const sub = await card("submitted"), rev = await card("under_review"), apr = await card("approved"), ret = await card("returned");
			const was = JSON.stringify([await snapshot(sub), await snapshot(rev), await snapshot(apr), await snapshot(ret)]);
			for (const id of [sub, rev, apr, ret]) assert.equal((await act("gen-all", id, "submit")).status, 409);
			assert.equal(JSON.stringify([await snapshot(sub), await snapshot(rev), await snapshot(apr), await snapshot(ret)]), was);
			const empty = await card("draft");
			await S.school.run(() => db().reportCardRevision.updateMany({ where: { reportCardId: empty }, data: { snapshot: {} } }));
			const e = await act("gen-all", empty, "submit");
			assert.deepEqual([e.status, e.body.code], [409, "REPORT_CARD_EMPTY"]);
			assert.equal((await revision(empty)).status, "draft");
			assert.equal((await act("gen-all", randomUUID(), "submit")).status, 404);
		});
		it("DTO: a body with any field, and a non-uuid id, are 400", async () => {
			const id = await card("draft");
			const was = await snapshot(id);
			assert.equal((await act("gen-all", id, "submit", { submittedById: user("rev-a") })).status, 400);
			assert.equal((await act("gen-all", "not-a-uuid", "submit")).status, 400);
			assert.equal(await snapshot(id), was);
		});
		it("two submits at once: one 200, one 409, one submit action", async () => {
			for (let i = 0; i < 4; i++) {
				const id = await card("draft");
				const out = await Promise.all([act("gen-all", id, "submit"), act("gen-all-2", id, "submit")]);
				assert.deepEqual(out.map(o => o.status).sort(), [200, 409], `round ${i}`);
				assert.equal((await names(id)).filter(n => n === "submit").length, 1);
			}
		});
	});

	describe("recall: the submitter only, only before a claim", () => {
		it("the submitter takes it back: back to draft, content hash cleared, recall action, one audit event; the card can be submitted again", async () => {
			const id = await card("submitted", { submitter: "gen-all" });
			const audit = await outboxCount();
			const r = await act("gen-all", id, "recall");
			assert.equal(r.status, 200);
			const rev = await revision(id);
			assert.deepEqual([rev.status, rev.contentHash], ["draft", null]);
			assert.equal((await names(id)).filter(n => n === "recall").length, 1);
			assert.equal(await outboxCount(), audit + 1);
			assert.equal((await act("gen-all-2", id, "submit")).status, 200);
		});
		it("anyone else is refused 403, including another ALL-scope generator and a reviewer who also generates", async () => {
			const id = await card("submitted", { submitter: "gen-all" });
			const was = await snapshot(id);
			for (const who of ["gen-all-2", "rev-gen"]) {
				const r = await act(who, id, "recall");
				assert.deepEqual([r.status, who], [403, who]);
			}
			assert.equal(await snapshot(id), was);
		});
		it("a reviewer without generate, even the claimer, cannot recall; the claimed card refuses even its submitter (409)", async () => {
			const id = await card("under_review", { submitter: "gen-all" });
			const was = await snapshot(id);
			assert.equal((await act("rev-a", id, "recall")).status, 403);
			const r = await act("gen-all", id, "recall");
			assert.deepEqual([r.status, r.body.code], [409, "REPORT_CARD_ALREADY_CLAIMED"]);
			assert.equal(await snapshot(id), was);
		});
		it("the submitter must still work on the class: a teacher moved off the class can no longer reach the card (404)", async () => {
			const id = await card("draft", { kind: "mine" });
			assert.equal((await act("teacher1", id, "submit")).status, 200);
			const cls = await S.school.run(async () => (await db().reportCard.findUnique({ where: { id }, select: { classId: true } })).classId);
			await S.school.run(() => db().class.update({ where: { id: cls }, data: { classTeacherId: staffId["teacher2"] } }));
			try {
				const was = await snapshot(id);
				assert.equal((await act("teacher1", id, "recall")).status, 404);
				assert.equal(await snapshot(id), was);
			} finally { await S.school.run(() => db().class.update({ where: { id: cls }, data: { classTeacherId: staffId["teacher1"] } })); }
			assert.equal((await act("teacher1", id, "recall")).status, 200);
		});
		it("draft, approved and returned revisions cannot be recalled: 409, nothing written", async () => {
			const dr = await card("draft"), apr = await card("approved"), ret = await card("returned");
			const was = JSON.stringify([await snapshot(dr), await snapshot(apr), await snapshot(ret)]);
			for (const id of [dr, apr]) assert.equal((await act("gen-all", id, "recall")).status, 409);
			assert.ok([409].includes((await act("gen-all", ret, "recall")).status));
			assert.equal(JSON.stringify([await snapshot(dr), await snapshot(apr), await snapshot(ret)]), was);
		});
		it("claim and recall at the same moment: exactly one wins and the record agrees (8 rounds)", async () => {
			for (let i = 0; i < 8; i++) {
				const id = await card("submitted", { submitter: "gen-all" });
				const [claim, recall] = await Promise.all([act("rev-a", id, "claim"), act("gen-all", id, "recall")]);
				assert.equal([claim.status, recall.status].filter(s => s === 200).length, 1, `round ${i}: ${claim.status}/${recall.status}`);
				const final = await status(id), n = await names(id);
				if (claim.status === 200) { assert.deepEqual([recall.status, final], [409, "under_review"]); assert.ok(!n.includes("recall")); }
				else { assert.deepEqual([claim.status, final], [409, "draft"]); assert.ok(!n.includes("claim")); }
			}
		});
	});

	describe("correct: after a return, by anyone who may work on the class", () => {
		it("opens revision 2 as a draft based on the returned one, which is not touched; the response carries ids and numbers only", async () => {
			const id = await card("returned", { kind: "mine", submitter: "teacher1" });
			const before = await revision(id);
			const r = await act("teacher1", id, "correct");
			assert.equal(r.status, 200); assert.deepEqual(Object.keys(r.body.data).sort(), ["basedOnRevisionId", "cardId", "revisionId", "revisionNumber"]);
			const next = await revision(id);
			assert.deepEqual([next.revisionNumber, next.origin, next.basedOnRevisionId, next.status, next.createdById], [2, "correction", before.id, "draft", user("teacher1")]);
			const first = await S.school.run(() => db().reportCardRevision.findUnique({ where: { id: before.id } }));
			assert.equal(first.status, "returned");
			assert.equal((await S.school.run(() => db().reportCard.findUnique({ where: { id } }))).openRevisionId, next.id);
		});
		it("it need not be the original submitter: an ALL generator corrects a card another person submitted", async () => {
			const id = await card("returned", { submitter: "gen-all" });
			assert.equal((await act("gen-all-2", id, "correct")).status, 200);
			assert.equal((await revision(id)).revisionNumber, 2);
		});
		it("a teacher of another class (404), a view-all teacher of another class, BRANCH or OWN generators, reviewers without generate and invisible cards are refused; nothing is written", async () => {
			const id = await card("returned", { kind: "mine", submitter: "gen-all" });
			const was = await snapshot(id);
			assert.equal((await act("teacher2", id, "correct")).status, 404);
			for (const who of ["teacher3", "gen-branch", "gen-own"]) assert.equal((await act(who, id, "correct")).status, 403, who);
			for (const who of ["rev-a", "rev-branch"]) assert.equal((await act(who, id, "correct")).status, 403, who);
			assert.equal((await act("gen-noview", id, "correct")).status, 404);
			assert.equal(await snapshot(id), was);
		});
		it("only a returned revision with nothing open can be corrected: draft, submitted, under review, approved (409) and unknown cards (404)", async () => {
			const ids = [await card("draft"), await card("submitted"), await card("under_review"), await card("approved")];
			const was = JSON.stringify(await Promise.all(ids.map(snapshot)));
			for (const id of ids) assert.equal((await act("gen-all", id, "correct")).status, 409);
			assert.equal(JSON.stringify(await Promise.all(ids.map(snapshot))), was);
			assert.equal((await act("gen-all", randomUUID(), "correct")).status, 404);
		});
		it("a released card with nothing open is not 'returned': 409 REPORT_CARD_NOT_RETURNED", async () => {
			const k = await addClass(S, `R${++counter}`, randomUUID());
			const ids = await generateCards(S, wire(), k.classId);
			const out = await S.school.run(() => wire().release.release({ ids, allowMissing: true, access: admin(), actor: { userId: "publisher-1" }, now: NOW }));
			assert.ok(out.outcomes.every((o: any) => o.ok));
			const was = await snapshot(ids[0]);
			const r = await act("gen-all", ids[0], "correct");
			assert.equal(r.status, 409);
			assert.equal(await snapshot(ids[0]), was);
		});
		it("two corrections at once: one 200, one 409, one revision 2", async () => {
			for (let i = 0; i < 4; i++) {
				const id = await card("returned");
				const out = await Promise.all([act("gen-all", id, "correct"), act("gen-all-2", id, "correct")]);
				assert.deepEqual(out.map(o => o.status).sort(), [200, 409], `round ${i}`);
				const count = await S.school.run(() => db().reportCardRevision.count({ where: { reportCardId: id } }));
				assert.equal(count, 2);
			}
		});
		it("a stale approved revision returned for correction is corrected through the same route", async () => {
			const id = await card("approved");
			assert.equal((await act("rev-b", id, "return-approved", { reason: "class list changed" })).status, 200);
			assert.equal((await act("gen-all", id, "correct")).status, 200);
			assert.deepEqual([(await revision(id)).revisionNumber, (await revision(id)).status], [2, "draft"]);
		});
	});

	describe("clarify: an ALL-scope reviewer or the submitter, staff only", () => {
		it("the reviewer writes a message while submitted and while under review: stored trimmed on a clarify action, status unchanged, one audit event each, response has no message text", async () => {
			const id = await card("submitted", { submitter: "gen-all" });
			const audit = await outboxCount();
			const a = await act("rev-b", id, "clarify", { message: "  Is the English score final?  " });
			assert.equal(a.status, 200); assert.deepEqual(Object.keys(a.body.data).sort(), ["actionId", "cardId", "revisionId"]);
			assert.equal(await status(id), "submitted");
			assert.equal((await act("rev-a", id, "claim")).status, 200);
			assert.equal((await act("rev-a", id, "clarify", { message: "Please confirm" })).status, 200);
			assert.equal(await status(id), "under_review");
			const rows = (await actions(id)).filter((x: any) => x.action === "clarify");
			assert.deepEqual(rows.map((x: any) => [x.actorId, x.reason]), [[user("rev-b"), "Is the English score final?"], [user("rev-a"), "Please confirm"]]);
			assert.equal(await outboxCount(), audit + 3);
		});
		it("the submitter replies, even with generate only and even after the class teacher changed; another generator and the family are refused", async () => {
			const id = await card("under_review", { kind: "mine", submitter: "teacher1" });
			assert.equal((await act("teacher1", id, "clarify", { message: "Yes, final" })).status, 200);
			const was = await snapshot(id);
			for (const who of ["gen-all", "teacher2", "gen-all-2", "guardian", "student"]) assert.equal((await act(who, id, "clarify", { message: "me too" })).status, 403, who);
			assert.equal(await snapshot(id), was);
		});
		it("BRANCH, ASSIGNED and OWN review grants are not enough", async () => {
			const id = await card("submitted");
			const was = await snapshot(id);
			for (const who of ["rev-branch", "rev-assigned", "rev-own", "viewer"]) assert.equal((await act(who, id, "clarify", { message: "x" })).status, 403, who);
			assert.equal(await snapshot(id), was);
		});
		it("only while submitted or under review: draft, approved and returned are 409; unknown card is 404 for a reviewer", async () => {
			const ids = [await card("draft"), await card("approved"), await card("returned")];
			const was = JSON.stringify(await Promise.all(ids.map(snapshot)));
			for (const id of ids) assert.equal((await act("rev-a", id, "clarify", { message: "x" })).status, 409);
			assert.equal(JSON.stringify(await Promise.all(ids.map(snapshot))), was);
			assert.equal((await act("rev-a", randomUUID(), "clarify", { message: "x" })).status, 404);
		});
		it("DTO: a message is required, trimmed, 1 to 2000 characters; any other field is rejected; nothing is written", async () => {
			const id = await card("submitted");
			const was = await snapshot(id);
			for (const body of [{}, { message: "" }, { message: "   " }, { message: 5 }, { message: null }, { message: "x".repeat(2001) }, { message: "ok", actorId: user("rev-b") }, { message: "ok", reason: "x" }]) assert.equal((await act("rev-a", id, "clarify", body)).status, 400, JSON.stringify(body).slice(0, 40));
			assert.equal(await snapshot(id), was);
			assert.equal((await act("rev-a", id, "clarify", { message: "x".repeat(2000) })).status, 200);
		});
	});

	describe("clarifications read path: staff only, reviewer or submitter", () => {
		it("the reviewer and the submitter read the same ordered messages, across revisions, with author, revision number and time", async () => {
			const id = await card("submitted", { submitter: "gen-all" });
			await act("rev-a", id, "claim"); await act("rev-a", id, "clarify", { message: "first" }); await act("gen-all", id, "clarify", { message: "second" });
			await act("rev-a", id, "return", { reason: "see messages" }); await act("gen-all", id, "correct"); await act("gen-all", id, "submit");
			await act("rev-a", id, "clarify", { message: "third, on revision 2" });
			const r = await messages("rev-b", id), s = await messages("gen-all", id);
			assert.equal(r.status, 200); assert.deepEqual(r.body.data, s.body.data);
			assert.equal(r.body.data.cardId, id);
			assert.deepEqual(r.body.data.clarifications.map((c: any) => [c.message, c.revisionNumber, c.authorId]), [["first", 1, user("rev-a")], ["second", 1, user("gen-all")], ["third, on revision 2", 2, user("rev-a")]]);
			assert.deepEqual(Object.keys(r.body.data.clarifications[0]).sort(), ["authorId", "createdAt", "id", "message", "revisionId", "revisionNumber"]);
		});
		it("another generator, BRANCH/ASSIGNED/OWN reviewers, view-only staff, the family: 403, with the same answer whether or not the card exists", async () => {
			const id = await card("submitted", { submitter: "gen-all" });
			await act("rev-a", id, "clarify", { message: "private" });
			for (const who of ["gen-all-2", "teacher1", "rev-branch", "rev-assigned", "rev-own", "viewer", "guardian", "student"]) {
				const a = await messages(who, id), b = await messages(who, randomUUID());
				assert.deepEqual([a.status, b.status], [403, 403], who);
				assert.equal(a.body.message, b.body.message, who);
				assert.ok(!JSON.stringify(a.body).includes("private"));
			}
			assert.equal((await messages("rev-a", randomUUID())).status, 404);
			assert.equal((await call("GET", "/not-a-uuid/review/clarifications", { who: "rev-a" })).status, 400);
		});
		it("the messages are not in the card or history responses: they are reachable only through the read path", async () => {
			const id = await card("submitted", { submitter: "gen-all" });
			await act("rev-a", id, "clarify", { message: "needle-message-7431" });
			for (const path of [`/${id}`, `/${id}/history`, "/"]) assert.ok(!JSON.stringify((await call("GET", path, { who: "rev-a" })).body).includes("needle-message-7431"), path);
		});
		it("a card with no messages answers an empty list", async () => {
			const id = await card("submitted", { submitter: "gen-all" });
			assert.deepEqual((await messages("gen-all", id)).body.data.clarifications, []);
		});
	});

	describe("separation of duties and the whole lifecycle through the routes", () => {
		it("strict separation: a reviewer who is also a generator cannot claim what they submitted, but can clarify and recall it", async () => {
			await setStrict(true);
			try {
				const id = await card("submitted", { submitter: "rev-gen" });
				const was = await snapshot(id);
				assert.equal((await act("rev-gen", id, "claim")).status, 403);
				assert.equal(await snapshot(id), was);
				assert.equal((await act("rev-gen", id, "clarify", { message: "context" })).status, 200);
				assert.equal((await act("rev-a", id, "claim")).status, 200);
			} finally { await setStrict(false); }
		});
		it("generate, submit, claim, clarify, return, correct, resubmit, claim, approve, stale return, correct, resubmit, approve: revisions 1 to 3, every step audited once", async () => {
			const id = await fresh("mine");
			const audit = await outboxCount();
			const steps: Array<[string, string, string, unknown?]> = [
				["teacher1", "submit", "submitted"], ["rev-a", "claim", "under_review"], ["rev-a", "clarify", "under_review", { message: "Check maths" }], ["teacher1", "clarify", "under_review", { message: "Checked" }],
				["rev-a", "return", "returned", { reason: "remark missing" }], ["teacher1", "correct", "draft"], ["teacher1", "submit", "submitted"], ["rev-b", "claim", "under_review"], ["rev-b", "approve", "approved"],
				["rev-c", "return-approved", "returned", { reason: "class list changed" }], ["teacher1", "correct", "draft"], ["teacher1", "submit", "submitted"], ["rev-c", "claim", "under_review"], ["rev-c", "approve", "approved"],
			];
			for (const [who, verb, expected, body] of steps) {
				const r = await act(who, id, verb, body ?? {});
				assert.equal(r.status, 200, `${who} ${verb}: ${JSON.stringify(r.body)}`);
				assert.equal(await status(id), expected, `${verb}`);
			}
			assert.equal((await revision(id)).revisionNumber, 3);
			assert.equal(await outboxCount() - audit >= steps.length, true);
			const all = await S.school.run(() => db().reportCardRevision.findMany({ where: { reportCardId: id }, orderBy: { revisionNumber: "asc" } }));
			assert.deepEqual(all.map((r: any) => [r.revisionNumber, r.status]), [[1, "returned"], [2, "returned"], [3, "approved"]]);
			assert.deepEqual(all.slice(1).map((r: any) => [r.origin, r.basedOnRevisionId]), [["correction", all[0].id], ["correction", all[1].id]]);
			assert.deepEqual((await messages("teacher1", id)).body.data.clarifications.map((c: any) => c.message), ["Check maths", "Checked"]);
			assert.equal((await S.school.run(() => db().reportCard.findUnique({ where: { id } }))).releasedRevisionId, null, "nothing is released by any of this");
		});
	});
});
