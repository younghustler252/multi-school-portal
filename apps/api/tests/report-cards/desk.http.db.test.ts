/*
| R2.3 piece 5: the Desk read model and the review workspace over HTTP, through the REAL middleware stack, on a real tenant schema.
| The school: four classes. JSS 1 (main branch, led by T1): a approved and ready, b under review (claimed by R1, reassigned to R2), c submitted.
| JSS 2 (Annex branch, led by T2): draft, returned, approved, then a new student joins the class list (every open card is stale; that student is expected).
| JSS 3 (main, no class teacher): three drafts with an unpublished subject (incomplete). JSS 4 (main): all three released; one student joins later (expected).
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
import { addClass, db, generateCards, releaseAll, seedSource, Source, wire, NOW } from "./source-fixture";
import { access, approveCards, reviewerAccess } from "./helpers";

const SUB = `dk${randomBytes(3).toString("hex")}`;
const R1 = randomUUID(), R2 = randomUUID(), PREP = "preparer-1";
const STAGES = ["expected", "draft", "submitted", "under_review", "returned", "approved", "published"];
const ATTENTION = ["returned_awaiting_correction", "submitted_awaiting_claim", "under_review", "stale_source", "incomplete_required_content", "approved_awaiting_release"];

describe("report cards desk and review workspace over HTTP (real middleware, real tenant schema)", { skip: dbTestsEnabled ? false : skipReason }, () => {
	let S: Source, Other: Source, server: http.Server, port: number;
	const tokens: Record<string, string> = {};
	const c: { c1: string; c2: string; c3: string; c4: string; annex: string; t1: string; t2: string } = {} as any;
	const card: Record<string, string> = {};
	let tick = 0;
	const at = () => new Date(NOW.getTime() + (++tick) * 1000);

	before(async () => {
		S = await seedSource({ englishSheet: "none" });
		Other = await seedSource({ englishSheet: "none" });
		const t = wire();
		const idOf = (cls: string, st: string) => S.school.run(async () => (await db().reportCard.findFirstOrThrow({ where: { classId: cls, studentId: st, termId: S.termId } })).id as string);
		await S.school.run(async () => {
			const d = db();
			c.annex = (await d.branch.create({ data: { name: "Annex", code: "ANX" } })).id;
			c.t1 = (await d.staff.create({ data: { firstName: "Tee", lastName: "One" } })).id;
			c.t2 = (await d.staff.create({ data: { firstName: "Tee", lastName: "Two" } })).id;
			await d.classSubject.delete({ where: { id: S.english.csId } });
			await d.class.update({ where: { id: S.classId }, data: { classTeacherId: c.t1 } });
		});
		c.c1 = S.classId;
		const k2 = await addClass(S, "JSS 2", "00000000-0000-4000-8000-0000000000c2");
		const k3 = await addClass(S, "JSS 3", "00000000-0000-4000-8000-0000000000c3");
		const k4 = await addClass(S, "JSS 4", "00000000-0000-4000-8000-0000000000c4");
		Object.assign(c, { c2: k2.classId, c3: k3.classId, c4: k4.classId });
		await S.school.run(async () => {
			const d = db();
			await d.class.update({ where: { id: c.c2 }, data: { branchId: c.annex, classTeacherId: c.t2 } });
			const english = (await d.subject.findFirstOrThrow({ where: { name: "English" } })).id;
			await d.classSubject.create({ data: { classId: c.c3, subjectId: english, staffId: S.staffId, termId: S.termId } });
			for (const [n, uid] of [["R1", R1], ["R2", R2]] as const) {
				const st = await d.staff.create({ data: { firstName: n, lastName: "Reviewer" } });
				await d.membership.create({ data: { userId: uid, persona: "STAFF", personaEntityId: st.id } });
			}
		});
		for (const k of [c.c1, c.c2, c.c3, c.c4]) await generateCards(S, t, k);
		const ids = { a: await idOf(c.c1, S.students.a), b: await idOf(c.c1, S.students.b), c: await idOf(c.c1, S.students.c),
			a2: await idOf(c.c2, k2.students.a), b2: await idOf(c.c2, k2.students.b), c2: await idOf(c.c2, k2.students.c),
			a3: await idOf(c.c3, k3.students.a), a4: await idOf(c.c4, k4.students.a), b4: await idOf(c.c4, k4.students.b), c4: await idOf(c.c4, k4.students.c) };
		Object.assign(card, ids);
		const mgr = Object.assign(access({ me: "mgr", can: ["report_cards.view", "report_cards.review_manage"] }), { userId: "mgr" });
		await S.school.run(async () => {
			await approveCards(t.lifecycle, [ids.a], { submitter: PREP, reviewer: R1, now: at() });
			await t.lifecycle.submit({ cardId: ids.b, actor: { userId: PREP }, now: at() });
			await t.lifecycle.claim({ cardId: ids.b, actor: { userId: R1 }, access: reviewerAccess(R1), now: at() });
			await t.lifecycle.reassign({ cardId: ids.b, actor: { userId: "mgr" }, access: mgr, target: { userId: R2, access: reviewerAccess(R2) }, reason: "cover", now: at() });
			await t.lifecycle.submit({ cardId: ids.c, actor: { userId: PREP }, now: at() });
			await t.lifecycle.submit({ cardId: ids.b2, actor: { userId: PREP }, now: at() });
			await t.lifecycle.claim({ cardId: ids.b2, actor: { userId: R1 }, access: reviewerAccess(R1), now: at() });
			await t.lifecycle.returnForCorrection({ cardId: ids.b2, reason: "Remark is wrong", actor: { userId: R1 }, access: reviewerAccess(R1), now: at() });
			await approveCards(t.lifecycle, [ids.c2], { submitter: PREP, reviewer: R1, now: at() });
			const e2 = await db().student.create({ data: { firstName: "Late", lastName: "Joiner", branchId: c.annex } });
			await db().enrolment.create({ data: { studentId: e2.id, classId: c.c2, termId: S.termId, status: "active" } });
		});
		assert.ok((await releaseAll(S, t, [ids.a4, ids.b4, ids.c4])).outcomes.every((o: any) => o.ok));
		await S.school.run(async () => { await db().enrolment.create({ data: { studentId: S.extra.studentId, classId: c.c4, termId: S.termId, status: "active" } }); });
		await generateCards(Other, wire());

		await S.school.run(async () => {
			const d = db();
			const { TokenService } = await import("../../src/shared/services/token.service");
			const person = async (label: string, persona: "STAFF" | "GUARDIAN", entityId: string, perms: Record<string, string>, branches: string[] = []) => {
				const role = await d.schoolRole.create({ data: { name: `role-${label}`, kind: "CUSTOM", persona, permissions: { create: Object.entries(perms).map(([permissionKey, scope]) => ({ permissionKey, scope })) } } });
				const m = await d.membership.create({ data: { userId: `user-${label}`, persona, personaEntityId: entityId, roles: { create: [{ roleId: role.id }] } } });
				for (const branchId of branches) await d.staffBranch.create({ data: { staffId: entityId, branchId } });
				tokens[label] = new TokenService().generateAccessToken({ sub: `user-${label}`, tid: S.school.schoolId, mid: m.id, mcp: false });
			};
			const staff = async (n: string) => (await d.staff.create({ data: { firstName: n, lastName: "Staff" } })).id as string;
			await person("admin", "STAFF", await staff("Admin"), { "report_cards.view": "ALL", "report_cards.publish": "ALL" });
			await person("principal", "STAFF", await staff("Principal"), { "report_cards.view": "ALL", "report_cards.review": "ALL", "report_cards.review_manage": "ALL" });
			await person("branch-main", "STAFF", await staff("BM"), { "report_cards.view": "BRANCH" }, [S.branchId]);
			await person("branch-annex", "STAFF", await staff("BA"), { "report_cards.view": "BRANCH" }, [c.annex]);
			await person("branch-reviewer", "STAFF", await staff("BR"), { "report_cards.view": "BRANCH", "report_cards.review": "BRANCH" }, [S.branchId]);
			await person("teacher1", "STAFF", c.t1, { "report_cards.view": "ASSIGNED" });
			await person("teacher2", "STAFF", c.t2, { "report_cards.view": "ASSIGNED" });
			await person("nobody", "STAFF", await staff("Nobody"), {});
			const g = await d.guardian.create({ data: { firstName: "Gina", lastName: "Parent", email: "gina@x.com" } });
			await d.studentGuardian.create({ data: { guardianId: g.id, studentId: S.students.a, relation: "mother", isPrimary: false } });
			await person("guardian", "GUARDIAN", g.id, { "report_cards.view": "OWN" });
		});

		const guard = new Pool({ connectionString: testDatabaseUrl, max: 1 });
		try { await guard.query("SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='School'").then(r => { if (!r.rowCount) throw new Error("the public schema is not migrated in this test database"); }); } finally { await guard.end(); }
		const { prisma } = await import("../../src/infrastructure/database/prisma/prisma.client");
		await prisma.school.create({ data: { id: S.school.schoolId, name: "Desk School", subdomain: SUB, email: `${SUB}@x.com`, status: "active", isActive: true, schemaName: S.school.schemaName, schemaProvisionedAt: new Date() } as any });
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
		await S?.school.drop(); await Other?.school.drop();
		const { disposeContainer } = await import("../../src/container");
		await disposeContainer().catch(() => undefined);
		const { redisConnection } = await import("../../src/infrastructure/jobs/connection");
		redisConnection.disconnect();
	});

	const call = (method: string, path: string, o: { who?: string; body?: unknown } = {}) => new Promise<{ status: number; body: any }>((resolve, reject) => {
		const payload = o.body === undefined ? undefined : JSON.stringify(o.body);
		const req = http.request({ host: "127.0.0.1", port, method, path: `/api/v1/report-cards${path}`, headers: {
			host: `${SUB}.localhost`, ...(o.who ? { authorization: `Bearer ${tokens[o.who]}` } : {}), ...(payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}) } }, res => {
			let raw = ""; res.on("data", x => (raw += x));
			res.on("end", () => { let body: any = raw; try { body = JSON.parse(raw); } catch { /* not json */ } resolve({ status: res.statusCode!, body }); });
		});
		req.on("error", reject); if (payload) req.write(payload); req.end();
	});
	const data = (r: { body: any }) => r.body.data ?? r.body;
	const qs = (o: Record<string, string | number | undefined>) => "?" + Object.entries(o).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join("&");
	const overview = async (who: string, f: Record<string, string | undefined> = {}) => { const r = await call("GET", `/desk/overview${qs(f)}`, { who }); assert.equal(r.status, 200, JSON.stringify(r.body)); return data(r); };
	const queue = async (who: string, f: Record<string, string | number | undefined> = {}) => { const r = await call("GET", `/desk/queue${qs({ limit: 100, ...f })}`, { who }); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body as { data: any[]; meta: any }; };

	it("overview: exact counts for ALL scope, counts add up, indicators derived from state, no overdue anywhere", async () => {
		const o = await overview("admin");
		assert.deepEqual(o.counts.byStage, { expected: 2, draft: 4, submitted: 1, under_review: 1, returned: 1, approved: 2, published: 3 });
		assert.equal(o.counts.total, 14);
		assert.equal(Object.values(o.counts.byStage as Record<string, number>).reduce((a, b) => a + b, 0), o.counts.total);
		assert.equal(o.counts.readyForPublication, 1, "only the fresh, complete, approved card of JSS 1");
		assert.deepEqual(o.counts.attention, { returned_awaiting_correction: 1, submitted_awaiting_claim: 1, under_review: 1, stale_source: 2, incomplete_required_content: 3, approved_awaiting_release: 2 });
		assert.deepEqual(Object.keys(o.counts.attention).sort(), [...ATTENTION].sort());
		assert.ok(!/overdue|due|sla|deadline|countdown/i.test(JSON.stringify(o)));
		assert.equal(o.term.name, "first");
		assert.deepEqual(o.filterOptions.classes.map((x: any) => x.name), ["JSS 1", "JSS 2", "JSS 3", "JSS 4"]);
		assert.deepEqual(o.can, { review: false, reassign: false, publish: true });
		assert.equal(o.filterOptions.reviewers, undefined, "reviewer options are for review holders only");
	});

	it("queue: every status filter returns exactly the overview count; ready_for_publication is the approved subset; rows carry the indicators", async () => {
		const o = await overview("admin");
		for (const s of STAGES) {
			const q = await queue("admin", { status: s });
			assert.equal(q.meta.total, o.counts.byStage[s], s);
			assert.equal(q.data.length, o.counts.byStage[s], s);
			assert.ok(q.data.every((r: any) => r.stage === s));
		}
		const ready = await queue("admin", { status: "ready_for_publication" });
		assert.deepEqual(ready.data.map((r: any) => r.cardId), [card.a]);
		for (const a of ATTENTION) assert.equal((await queue("admin", { attention: a })).meta.total, o.counts.attention[a], a);
		const all = await queue("admin");
		assert.equal(all.meta.total, 14);
		const byKey = new Map(all.data.map((r: any) => [r.key, r]));
		assert.deepEqual((byKey.get(card.a) as any).attention, ["approved_awaiting_release"]);
		assert.deepEqual((byKey.get(card.c2) as any).attention, ["stale_source", "approved_awaiting_release"]);
		assert.deepEqual((byKey.get(card.a3) as any).attention, ["incomplete_required_content"]);
		assert.equal((byKey.get(card.a4) as any).attention.length, 0);
		assert.equal(all.data.filter((r: any) => r.cardId === null).length, 2, "expected rows have no card id");
		assert.ok(all.data.every((r: any) => r.attention.every((x: string) => ATTENTION.includes(x))));
	});

	it("queue: stable sort and pagination: pages never overlap, never skip, and the total is the same on every page", async () => {
		const full = (await queue("admin")).data.map((r: any) => r.key);
		const seen: string[] = [];
		for (let page = 1; page <= 4; page++) {
			const q = await queue("admin", { limit: 4, page });
			assert.equal(q.meta.total, 14); seen.push(...q.data.map((r: any) => r.key));
			assert.equal(q.data.length, page < 4 ? 4 : 2);
		}
		assert.deepEqual(seen, full);
		assert.equal(new Set(seen).size, 14);
		const names = (await queue("admin")).data.map((r: any) => r.class?.name ?? "");
		assert.deepEqual(names, [...names].sort(), "ordered by class name, then student name");
		const beyond = await queue("admin", { limit: 4, page: 9 });
		assert.equal(beyond.data.length, 0);
		assert.equal(beyond.meta.total, 14, "an out-of-range page keeps the real total");
		assert.equal(beyond.meta.totalPages, 4);
		const beyondFiltered = await queue("admin", { status: "draft", limit: 2, page: 7 });
		assert.deepEqual([beyondFiltered.data.length, beyondFiltered.meta.total], [0, 4], "the same under a filter");
		assert.equal((await queue("admin", { status: "published", classId: c.c3, page: 3 })).meta.total, 0, "a filter that matches nothing is still total 0");
		assert.equal((await call("GET", "/desk/queue?limit=101", { who: "admin" })).status, 400);
		assert.equal((await call("GET", "/desk/queue?status=overdue", { who: "admin" })).status, 400);
		assert.equal((await call("GET", "/desk/queue?bogus=1", { who: "admin" })).status, 400);
	});

	it("combined filters agree between overview and queue: class, branch, teacher, status and attention", async () => {
		const f = { branchId: c.annex };
		assert.deepEqual((await overview("admin", f)).counts.byStage, { expected: 1, draft: 1, submitted: 0, under_review: 0, returned: 1, approved: 1, published: 0 });
		const q = await queue("admin", { ...f, attention: "stale_source" });
		assert.deepEqual(q.data.map((r: any) => r.key).sort(), [card.a2, card.c2].sort());
		const t1 = await queue("admin", { teacherId: c.t1, status: "approved" });
		assert.deepEqual(t1.data.map((r: any) => r.cardId), [card.a]);
		const cls = await queue("admin", { classId: c.c3, status: "draft" });
		assert.equal(cls.meta.total, 3);
		assert.equal((await queue("admin", { classId: c.c3, status: "approved" })).meta.total, 0);
		assert.equal((await queue("admin", { branchId: S.branchId, classId: c.c2 }).catch(() => ({ meta: { total: -1 } }))).meta.total, 0, "a class outside the chosen branch matches nothing");
	});

	it("scopes: ALL, BRANCH and ASSIGNED each count only their own classes, counts equal rows", async () => {
		const expectations: Record<string, { total: number; byStage: Record<string, number> }> = {
			"branch-main": { total: 10, byStage: { expected: 1, draft: 3, submitted: 1, under_review: 1, returned: 0, approved: 1, published: 3 } },
			"branch-annex": { total: 4, byStage: { expected: 1, draft: 1, submitted: 0, under_review: 0, returned: 1, approved: 1, published: 0 } },
			teacher1: { total: 3, byStage: { expected: 0, draft: 0, submitted: 1, under_review: 1, returned: 0, approved: 1, published: 0 } },
			teacher2: { total: 4, byStage: { expected: 1, draft: 1, submitted: 0, under_review: 0, returned: 1, approved: 1, published: 0 } },
		};
		for (const [who, want] of Object.entries(expectations)) {
			const o = await overview(who);
			assert.equal(o.counts.total, want.total, who); assert.deepEqual(o.counts.byStage, want.byStage, who);
			const q = await queue(who);
			assert.equal(q.meta.total, want.total, who); assert.equal(q.data.length, want.total, who);
			for (const s of STAGES) assert.equal((await queue(who, { status: s })).meta.total, want.byStage[s], `${who} ${s}`);
		}
		assert.deepEqual((await overview("teacher1")).filterOptions.classes.map((x: any) => x.name), ["JSS 1"]);
		assert.deepEqual((await overview("branch-annex")).filterOptions.classes.map((x: any) => x.name), ["JSS 2"]);
		assert.equal((await overview("teacher1")).scope, "ASSIGNED");
	});

	it("fail closed: out-of-scope, unknown and cross-tenant ids answer 404 exactly like each other, and nothing else is revealed", async () => {
		const unknown = randomUUID();
		const probes = [`branchId=${c.annex}`, `classId=${c.c2}`, `teacherId=${c.t2}`];
		for (const who of ["teacher1", "branch-main"]) {
			for (const p of probes) {
				const hidden = await call("GET", `/desk/queue?${p}`, { who });
				const missing = await call("GET", `/desk/queue?${p.split("=")[0]}=${unknown}`, { who });
				assert.equal(hidden.status, 404, `${who} ${p}`);
				assert.deepEqual([hidden.status, hidden.body.message?.replace(/\w+ not found/, "X not found")], [missing.status, missing.body.message?.replace(/\w+ not found/, "X not found")]);
				assert.equal((await call("GET", `/desk/overview?${p}`, { who })).status, 404);
			}
		}
		const otherClass = await call("GET", `/desk/queue?classId=${Other.classId}`, { who: "admin" });
		assert.equal(otherClass.status, 404, "another school's class id");
		const otherTerm = await call("GET", `/desk/queue?termId=${Other.termId}`, { who: "admin" });
		assert.equal(otherTerm.status, 404, "another school's term id");
		const otherCard = await S.school.run(async () => null);
		void otherCard;
		assert.equal((await call("GET", `/${unknown}/review/workspace`, { who: "principal" })).status, 404);
		for (const who of ["nobody"]) assert.equal((await call("GET", "/desk/overview", { who })).status, 403);
		assert.equal((await call("GET", "/desk/overview")).status, 401);
	});

	it("branch or assigned view never grants review or release; reviewer data is hidden from callers without the explicit ALL review grant", async () => {
		const q = await queue("branch-reviewer");
		assert.ok(q.data.every((r: any) => !("reviewer" in r)), "no reviewer key at all");
		assert.ok(!/reviewer|submittedBy|actor/i.test(JSON.stringify(q)));
		assert.equal((await call("GET", `/desk/queue?reviewerId=${R2}`, { who: "branch-reviewer" })).status, 403);
		assert.equal((await call("GET", `/desk/queue?reviewerId=${R2}`, { who: "admin" })).status, 403);
		assert.equal((await call("GET", `/${card.b}/review/workspace`, { who: "branch-reviewer" })).status, 403, "BRANCH review grant");
		assert.equal((await call("GET", `/${card.b}/review/workspace`, { who: "teacher1" })).status, 403, "the class teacher sees the card but not the workspace");
		assert.equal((await call("GET", `/${card.b}/review/workspace`, { who: "admin" })).status, 403, "view ALL and publish do not review");
		assert.equal((await call("POST", `/${card.c}/review/claim`, { who: "branch-reviewer", body: {} })).status, 403);
		assert.equal((await call("POST", "/publish", { who: "branch-main", body: { ids: [card.a] } })).status, 403);
		assert.equal((await call("GET", `/${card.b2}/review/workspace`, { who: "branch-main" })).status, 404, "out of the branch: the card is not even revealed");
	});

	it("reviewer filter uses the effective reviewer after reassignment, not stale claim history", async () => {
		const forR2 = await queue("principal", { reviewerId: R2 });
		assert.deepEqual(forR2.data.map((r: any) => r.cardId), [card.b]);
		assert.deepEqual(forR2.data[0].reviewer, { userId: R2, name: "R2 Reviewer" });
		assert.equal((await queue("principal", { reviewerId: R1 })).data.some((r: any) => r.cardId === card.b), false, "R1 claimed it first but no longer holds it");
		const r1 = (await queue("principal", { reviewerId: R1 })).data.map((r: any) => r.cardId);
		assert.deepEqual(r1.sort(), [card.a, card.c2].sort(), "approved cards keep the reviewer who claimed them");
		const o = await overview("principal", { reviewerId: R2 });
		assert.equal(o.counts.total, 1); assert.equal(o.counts.byStage.under_review, 1);
		const opts = (await overview("principal")).filterOptions.reviewers;
		assert.deepEqual(opts.map((x: any) => [x.userId, x.count]).sort(), [[R1, 2], [R2, 1]].sort());
		assert.equal((await call("GET", `/desk/queue?reviewerId=${randomUUID()}`, { who: "principal" })).status, 404);
		assert.deepEqual((await overview("principal")).can, { review: true, reassign: true, publish: false });
	});

	it("review workspace: staff data for an under-review card, effective approval, history and the explicit review grant", async () => {
		const w = data(await call("GET", `/${card.b}/review/workspace`, { who: "principal" }));
		assert.equal(w.card.student.name.includes("Pupil"), true);
		assert.equal(w.current.status, "under_review"); assert.equal(w.current.number, 1);
		assert.ok(w.current.content.snapshot && w.current.content.contentHash);
		assert.deepEqual(w.workflow.reviewer, { userId: R2, name: "R2 Reviewer" });
		assert.deepEqual(w.workflow.assignments.map((a: any) => [a.reviewer.userId, a.via]), [[R1, "claim"], [R2, "reassign"]]);
		assert.deepEqual(w.workflow.attention, ["under_review"]);
		const order = w.actions.map((a: any) => a.action);
		assert.deepEqual(order.slice(0, 3), ["generate", "submit", "claim"]);
		assert.deepEqual(order.slice(3).sort(), ["claim", "reassign"], "a reassignment and its paired claim share one timestamp, so their order is not asserted");
		assert.equal(w.released.current, null);
		const approved = data(await call("GET", `/${card.a}/review/workspace`, { who: "principal" }));
		assert.equal(approved.workflow.approvalEffective, true); assert.equal(approved.workflow.approvals.length, 1);
		assert.equal(approved.readiness.readyForPublication, true); assert.deepEqual(approved.readiness.blockers, []);
		assert.deepEqual(approved.workflow.attention, ["approved_awaiting_release"]);
		const stale = data(await call("GET", `/${card.c2}/review/workspace`, { who: "principal" }));
		assert.equal(stale.readiness.stale, true); assert.equal(stale.readiness.readyForPublication, false);
		assert.deepEqual(stale.readiness.blockers.map((b: any) => b.code), ["stale_source"]);
		const incomplete = data(await call("GET", `/${card.a3}/review/workspace`, { who: "principal" }));
		assert.deepEqual(incomplete.readiness.blockers.map((b: any) => b.code), ["incomplete_required_content"]);
		assert.deepEqual(incomplete.readiness.missingSubjects, ["English"]);
		const returned = data(await call("GET", `/${card.b2}/review/workspace`, { who: "principal" }));
		assert.equal(returned.current.status, "returned");
		assert.equal(returned.actions.find((a: any) => a.action === "return").reason, "Remark is wrong");
		assert.deepEqual(returned.workflow.attention, ["returned_awaiting_correction"]);
	});

	it("family never sees the Desk or any internal review state, over the desk routes, the card, its history and the list", async () => {
		for (const p of ["/desk/overview", "/desk/queue", `/${card.a}/review/workspace`]) assert.equal((await call("GET", p, { who: "guardian" })).status, p.includes("workspace") ? 404 : 403, p);
		const mine = await call("GET", `/${card.a}`, { who: "guardian" });
		assert.equal(mine.status, 404, "approved but not released: not visible to the family at all");
		const t = wire();
		await S.school.run(() => t.lifecycle.amend({ cardId: card.a4, reason: "Late score", actor: { userId: PREP }, now: NOW }));
		const out = await call("GET", `/${card.a4}`, { who: "guardian" });
		assert.equal(out.status, 404, "a guardian of another child");
		const texts = JSON.stringify([(await call("GET", "/", { who: "guardian" })).body]);
		assert.ok(!/under_review|submitted|reviewer|claim|approve|clarif|invalidate|contentHash|returned|actorId|submittedBy/i.test(texts), texts.slice(0, 300));
	});

	it("workspace keeps the working revision apart from released history after an amendment", async () => {
		const w = data(await call("GET", `/${card.a4}/review/workspace`, { who: "principal" }));
		assert.equal(w.current.number, 2); assert.equal(w.current.status, "draft"); assert.equal(w.current.origin, "amendment");
		assert.equal(w.current.amendmentReason, "Late score");
		assert.equal(w.released.current.number, 1);
		assert.deepEqual(w.released.history.map((h: any) => [h.number, h.status]), [[1, "released"]]);
		assert.ok(!JSON.stringify(w.released).includes("snapshot"), "released history carries no content, only identity");
		const o = await overview("admin");
		assert.equal(o.counts.byStage.draft, 5, "the amendment is a draft; the card still reads published to families");
		assert.equal((await queue("admin", { classId: c.c4, status: "draft" })).data[0].hasReleased, true);
	});

	it("query behaviour: statements do not grow with page size or row count (no N+1), and source fingerprints are read once per class with open cards", async () => {
		const { DeskRepository } = await import("../../src/modules/report-cards/repositories/desk.repository");
		const { DeskQueueUseCase, DeskOverviewUseCase } = await import("../../src/modules/report-cards/usecases/desk.usecases");
		const { ReportCardsRepository } = await import("../../src/modules/report-cards/repositories/report-cards.repository");
		const w = wire();
		const calls: string[] = [];
		const repo = new DeskRepository();
		for (const name of Object.getOwnPropertyNames(DeskRepository.prototype).filter(n => n !== "constructor" && typeof Object.getOwnPropertyDescriptor(DeskRepository.prototype, n)?.value === "function")) {
			const orig = (repo as any)[name].bind(repo);
			(repo as any)[name] = (...a: unknown[]) => { calls.push(name); return orig(...a); };
		}
		const fp = w.builder.currentFingerprint.bind(w.builder);
		w.builder.currentFingerprint = async (cl: string, tm: string) => { calls.push("fingerprint"); return fp(cl, tm); };
		const deps = { deskRepository: repo, reportCardsRepository: new ReportCardsRepository(), reportCardBuilder: w.builder };
		const who = access({ can: ["report_cards.view"] });
		const run = async (limit: number) => { calls.length = 0; await S.school.run(() => new DeskQueueUseCase(deps).execute({ limit, page: 1 } as never, who)); return [...calls]; };
		const small = await run(1), large = await run(100);
		assert.deepEqual(small.sort(), large.sort(), "one page of 1 row and one page of 14 rows issue the same statements");
		assert.equal(large.filter(x => x === "rows").length, 1);
		assert.equal(large.filter(x => x === "fingerprint").length, 4, "one per class with an open card: JSS 1 to 3, and JSS 4 after the amendment");
		calls.length = 0;
		await S.school.run(() => new DeskOverviewUseCase(deps).execute({} as never, who));
		assert.equal(calls.filter(x => x === "counts").length, 1);
		const repoCalls = calls.filter(x => x !== "fingerprint");
		assert.ok(repoCalls.length <= 8, `overview used ${repoCalls.join(",")}`);
	});
});
