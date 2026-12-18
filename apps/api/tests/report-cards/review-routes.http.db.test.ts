/*
| R2.3 piece 3: the review routes over HTTP, through the REAL middleware stack (tenant resolution, JWT, permission guard, AccessService), the real use cases,
| the real lifecycle service and a real tenant schema. The reassignment target's Access is loaded by the server; nothing about it comes from the request.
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
import { access, admin } from "./helpers";

const SUB = `rv${randomBytes(3).toString("hex")}`;
const STRICT = "report_cards.strict_separation";
const REVIEW = "report_cards.review", MANAGE = "report_cards.review_manage";

describe("review routes over HTTP (real middleware, real tenant schema)", { skip: dbTestsEnabled ? false : skipReason }, () => {
	let S: Source, server: http.Server, port: number, t: ReturnType<typeof wire>, otherBranch: string;
	const tokens: Record<string, string> = {};
	const members: Record<string, string> = {};
	const uid: Record<string, string> = {};
	let otherSchoolToken = "";

	async function person(label: string, persona: "STAFF" | "STUDENT" | "GUARDIAN", perms: Record<string, string>, o: { grantsAll?: boolean; extraRole?: Record<string, string>; status?: string; branches?: string[]; entity?: string } = {}) {
		const d = db(), userId = randomUUID(); uid[label] = userId;
		const entity = o.entity ?? (persona === "STAFF" ? (await d.staff.create({ data: { firstName: label, lastName: "Staff" } })).id : randomUUID());
		const mk = (name: string, p: Record<string, string>, grantsAll = false) => d.schoolRole.create({ data: { name, kind: "CUSTOM", persona, grantsAll, permissions: { create: Object.entries(p).map(([permissionKey, scope]) => ({ permissionKey, scope })) } } });
		const roles = [await mk(`role-${label}`, perms, o.grantsAll)];
		if (o.extraRole) roles.push(await mk(`extra-${label}`, o.extraRole));
		const m = await d.membership.create({ data: { userId, persona, personaEntityId: entity, status: o.status ?? "active", roles: { create: roles.map((r: any) => ({ roleId: r.id })) } } });
		for (const branchId of o.branches ?? []) await d.staffBranch.create({ data: { staffId: entity, branchId } });
		members[label] = m.id;
		const { TokenService } = await import("../../src/shared/services/token.service");
		tokens[label] = new TokenService().generateAccessToken({ sub: userId, tid: S.school.schoolId, mid: m.id, mcp: false });
	}

	before(async () => {
		S = await seedSource({ englishSheet: "none" });
		t = wire();
		await S.school.run(async () => {
			const d = db();
			otherBranch = (await d.branch.create({ data: { name: "Annex", code: "ANX" } })).id as string;
			const view = { "report_cards.view": "ALL" };
			await person("principal", "STAFF", { ...view, [REVIEW]: "ALL", [MANAGE]: "ALL" });
			await person("rev-a", "STAFF", { ...view, [REVIEW]: "ALL" });
			await person("rev-b", "STAFF", { ...view, [REVIEW]: "ALL" });
			await person("rev-c", "STAFF", { ...view, [REVIEW]: "ALL" });
			await person("submitter", "STAFF", { ...view, [REVIEW]: "ALL" });
			await person("rev-branch", "STAFF", { ...view, [REVIEW]: "BRANCH" }, { branches: [S.branchId] });
			await person("rev-assigned", "STAFF", { ...view, [REVIEW]: "ASSIGNED" });
			await person("rev-own", "STAFF", { ...view, [REVIEW]: "OWN" });
			await person("manage-branch", "STAFF", { ...view, [REVIEW]: "ALL", [MANAGE]: "BRANCH" }, { branches: [S.branchId] });
			await person("school-admin", "STAFF", {}, { grantsAll: true });
			await person("admin-manager", "STAFF", {}, { grantsAll: true, extraRole: { [MANAGE]: "ALL" } });
			await person("admin-reviewer", "STAFF", {}, { grantsAll: true, extraRole: { [REVIEW]: "ALL" } });
			await person("viewer", "STAFF", view);
			await person("nobody", "STAFF", {});
			await person("no-review-perm", "STAFF", view);
			await person("suspended", "STAFF", { ...view, [REVIEW]: "ALL" }, { status: "suspended" });
			await person("guardian", "GUARDIAN", { [REVIEW]: "ALL" });
		});
		await S.school.run(() => db().schoolSettingValue.deleteMany({}));

		const guard = new Pool({ connectionString: testDatabaseUrl, max: 1 });
		try { await guard.query("SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='School'").then(r => { if (!r.rowCount) throw new Error("the public schema is not migrated in this test database"); }); } finally { await guard.end(); }
		const { prisma } = await import("../../src/infrastructure/database/prisma/prisma.client");
		await prisma.school.create({ data: { id: S.school.schoolId, name: "Review School", subdomain: SUB, email: `${SUB}@x.com`, status: "active", isActive: true, schemaName: S.school.schemaName, schemaProvisionedAt: new Date() } as any });
		const { TokenService } = await import("../../src/shared/services/token.service");
		otherSchoolToken = new TokenService().generateAccessToken({ sub: uid["principal"], tid: randomUUID(), mid: "x", mcp: false });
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
	const review = (who: string, id: string, verb: string, body: unknown = {}) => call("POST", `/${id}/review/${verb}`, { who, body });
	const reassign = (who: string, id: string, reviewerUserId: unknown, reason: unknown = "needs cover") => review(who, id, "reassign", { reviewerUserId, reason });
	const user = (label: string) => uid[label];
	const submitter = () => ({ userId: uid["submitter"] });

	const open = (id: string) => S.school.run(async () => (await db().reportCardRevision.findFirst({ where: { reportCardId: id }, orderBy: { revisionNumber: "desc" } })));
	const actionNames = (id: string) => S.school.run(async () => (await db().reportCardAction.findMany({ where: { reportCardId: id }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] })));
	const outboxCount = () => S.school.run(() => db().auditOutbox.count());
	const snapshot = async (id: string) => JSON.stringify([await open(id), await actionNames(id), await outboxCount()]);
	const effective = async (id: string) => { const a = await actionNames(id); const replaced = new Set(a.filter((x: any) => x.action === "reassign").map((x: any) => x.refersToActionId)); const r = a.filter((x: any) => x.action === "claim" && !replaced.has(x.id)); return r.map((x: any) => x.actorId); };
	const asService = <T>(fn: () => Promise<T>) => S.school.run(fn);
	const setStrict = (on: boolean) => S.school.run(async () => { await db().schoolSettingValue.deleteMany({ where: { key: STRICT } }); if (on) await db().schoolSettingValue.create({ data: { key: STRICT, value: true } }); });

	let pool: string[] = [];
	let counter = 0;
	/** A card on a class of its own, brought to `to` through the real service so the state is exact. */
	async function card(to: "draft" | "submitted" | "under_review" | "approved", claimer = "rev-a"): Promise<string> {
		if (!pool.length) {
			const k = await addClass(S, `C${++counter}`, randomUUID());
			pool = await generateCards(S, wire(), k.classId);
		}
		const id = pool.pop()!;
		const acc = (label: string) => reviewAccess(label);
		await asService(async () => {
			if (to === "draft") return;
			await t.lifecycle.submit({ cardId: id, actor: submitter(), now: NOW });
			if (to === "submitted") return;
			await t.lifecycle.claim({ cardId: id, actor: { userId: user(claimer) }, access: acc(claimer), now: NOW });
			if (to === "under_review") return;
			await t.lifecycle.approve({ cardId: id, actor: { userId: user(claimer) }, access: acc(claimer), now: NOW });
		});
		return id;
	}
	const reviewAccess = (label: string) => Object.assign(access({ me: label, can: ["report_cards.view", REVIEW] }), { userId: uid[label] });
	const status = async (id: string) => (await open(id)).status;
	/** A card of a class of its own that is released, straight from draft, the way R2.2 did (a release spans the whole class). */
	const releasedCard = async (): Promise<string> => {
		const k = await addClass(S, `R${++counter}`, randomUUID());
		const ids = await generateCards(S, wire(), k.classId);
		const out = await asService(() => wire().release.release({ ids, allowMissing: true, access: admin(), actor: { userId: "publisher-1" }, now: NOW }));
		assert.ok(out.outcomes.every((o: any) => o.ok), JSON.stringify(out.outcomes));
		return ids[0];
	};

	describe("authentication, tenant isolation and the permission guard", () => {
		it("no token 401, garbage token 401, unknown school 404, another school's token 403", async () => {
			const id = await card("submitted");
			const was = await snapshot(id);
			assert.equal((await call("POST", `/${id}/review/claim`, { body: {} })).status, 401);
			assert.equal((await call("POST", `/${id}/review/claim`, { token: "nope", body: {} })).status, 401);
			assert.equal((await call("POST", `/${id}/review/claim`, { who: "rev-a", host: "nosuch.localhost", body: {} })).status, 404);
			assert.equal((await call("POST", `/${id}/review/claim`, { token: otherSchoolToken, body: {} })).status, 403);
			assert.equal(await snapshot(id), was);
		});
		it("view-only, no-permission and family accounts are refused on every review route, and nothing is written", async () => {
			const id = await card("under_review");
			const was = await snapshot(id);
			for (const who of ["viewer", "nobody", "guardian"]) {
				for (const verb of ["claim", "approve"]) assert.equal((await review(who, id, verb)).status, 403, `${who} ${verb}`);
				for (const verb of ["return", "return-approved"]) assert.equal((await review(who, id, verb, { reason: "x" })).status, 403, `${who} ${verb}`);
				assert.equal((await reassign(who, id, user("rev-b"))).status, 403, `${who} reassign`);
			}
			assert.equal(await snapshot(id), was);
		});
	});

	describe("ALL scope only: BRANCH, ASSIGNED and OWN review grants and a BRANCH manage grant never authorise", () => {
		it("claim, approve, return, return-approved and reassign are refused (403) and write nothing", async () => {
			const sub = await card("submitted"), rev = await card("under_review"), apr = await card("approved");
			for (const who of ["rev-branch", "rev-assigned", "rev-own"]) {
				const was = JSON.stringify([await snapshot(sub), await snapshot(rev), await snapshot(apr)]);
				assert.equal((await review(who, sub, "claim")).status, 403, `${who} claim`);
				assert.equal((await review(who, rev, "approve")).status, 403, `${who} approve`);
				assert.equal((await review(who, rev, "return", { reason: "x" })).status, 403, `${who} return`);
				assert.equal((await review(who, apr, "return-approved", { reason: "x" })).status, 403, `${who} return-approved`);
				assert.equal(JSON.stringify([await snapshot(sub), await snapshot(rev), await snapshot(apr)]), was, who);
			}
			const was = await snapshot(rev);
			assert.equal((await reassign("manage-branch", rev, user("rev-b"))).status, 403);
			assert.equal(await snapshot(rev), was);
		});
		it("a target whose review grant is BRANCH, ASSIGNED or OWN is refused with 422 (ineligible)", async () => {
			const id = await card("under_review");
			const was = await snapshot(id);
			for (const who of ["rev-branch", "rev-assigned", "rev-own"]) {
				const r = await reassign("principal", id, user(who));
				assert.deepEqual([r.status, r.body.code], [422, "REPORT_CARD_REVIEWER_INELIGIBLE"], who);
			}
			assert.equal(await snapshot(id), was);
		});
	});

	describe("the normal review path over HTTP", () => {
		it("claim then approve by the same ALL-scope reviewer; the response carries no internals beyond ids", async () => {
			const id = await card("submitted");
			const c = await review("rev-a", id, "claim");
			assert.equal(c.status, 200); assert.deepEqual(Object.keys(c.body.data).sort(), ["cardId", "revisionId"]);
			assert.equal(await status(id), "under_review");
			const a = await review("rev-a", id, "approve");
			assert.equal(a.status, 200); assert.equal(await status(id), "approved");
		});
		it("DTOs: an unknown field or a non-empty body on claim and approve is 400; return needs a non-blank reason, trims it, and caps its length", async () => {
			const id = await card("submitted");
			const was = await snapshot(id);
			assert.equal((await review("rev-a", id, "claim", { extra: 1 })).status, 400);
			assert.equal((await review("rev-a", "not-a-uuid", "claim")).status, 400);
			for (const body of [{}, { reason: "" }, { reason: "   " }, { reason: 5 }, { reason: "x".repeat(501) }, { reason: "ok", extra: true }]) assert.equal((await review("rev-a", id, "return", body)).status, 400, JSON.stringify(body).slice(0, 40));
			assert.equal(await snapshot(id), was);
		});
		it("a missing card is 404-class, and the return route on an under-review card needs its claimer", async () => {
			assert.ok([404, 409].includes((await review("rev-a", randomUUID(), "claim")).status));
			const id = await card("under_review", "rev-a");
			const was = await snapshot(id);
			assert.equal((await review("rev-b", id, "return", { reason: "mine" })).status, 403);
			assert.equal(await snapshot(id), was);
			assert.equal((await review("rev-a", id, "return", { reason: "  fix the remark  " })).status, 200);
			assert.equal((await actionNames(id)).find((a: any) => a.action === "return").reason, "fix the remark");
		});
	});

	describe("return an approved, unreleased (stale) revision", () => {
		it("any ALL-scope reviewer returns it with a reason: approval cancelled by an appended action, history kept, no open revision, correction is revision 2", async () => {
			const id = await card("approved", "rev-a");
			const before = await open(id);
			const r = await review("rev-b", id, "return-approved", { reason: "Class list changed" });
			assert.equal(r.status, 200); assert.equal(r.body.data.invalidated, 1);
			const after = await open(id);
			assert.deepEqual([after.status, after.approvedById, after.contentHash, after.id], ["returned", user("rev-a"), before.contentHash, before.id]);
			const names = (await actionNames(id)).map((a: any) => a.action);
			assert.equal(names.filter((n: string) => n === "approve").length, 1, "the approval row is never erased");
			assert.deepEqual([names.filter((n: string) => n === "invalidate").length, names.filter((n: string) => n === "return").length], [1, 1]);
			assert.equal((await S.school.run(() => db().reportCard.findUnique({ where: { id } }))).openRevisionId, null);
			await asService(() => t.lifecycle.correct({ cardId: id, actor: submitter(), now: NOW }));
			const next = await open(id);
			assert.deepEqual([next.revisionNumber, next.origin, next.basedOnRevisionId, next.status], [2, "correction", before.id, "draft"]);
			await asService(() => t.lifecycle.submit({ cardId: id, actor: submitter(), now: NOW }));
			assert.equal((await review("rev-c", id, "claim")).status, 200);
			assert.equal((await review("rev-c", id, "approve")).status, 200);
			assert.equal(await status(id), "approved", "the correction went through the normal lifecycle");
		});
		it("a reason is mandatory; an under-review, submitted or draft revision cannot use this route; the plain return route refuses an approved one", async () => {
			const apr = await card("approved"), rev = await card("under_review"), sub = await card("submitted"), dr = await card("draft");
			const was = JSON.stringify([await snapshot(apr), await snapshot(rev), await snapshot(sub), await snapshot(dr)]);
			assert.equal((await review("rev-b", apr, "return-approved", {})).status, 400);
			assert.equal((await review("rev-b", apr, "return-approved", { reason: " " })).status, 400);
			for (const id of [rev, sub, dr]) assert.equal((await review("rev-b", id, "return-approved", { reason: "x" })).status, 409);
			assert.equal((await review("rev-a", apr, "return", { reason: "x" })).status, 409);
			assert.equal(JSON.stringify([await snapshot(apr), await snapshot(rev), await snapshot(sub), await snapshot(dr)]), was);
		});
		it("a released revision cannot use it: released card is refused and unchanged", async () => {
			const id = await releasedCard();
			assert.equal(await status(id), "released");
			const was = await snapshot(id);
			const r = await review("rev-a", id, "return-approved", { reason: "too late" });
			assert.deepEqual([r.status, r.body.code], [409, "REPORT_CARD_NOTHING_TO_REVIEW"]);
			assert.equal(await snapshot(id), was);
		});
		it("two reviewers returning the same approved revision at once: one 200, one 409, one invalidate", async () => {
			for (let i = 0; i < 4; i++) {
				const id = await card("approved");
				const out = await Promise.all([review("rev-b", id, "return-approved", { reason: "a" }), review("rev-c", id, "return-approved", { reason: "b" })]);
				assert.deepEqual(out.map(o => o.status).sort(), [200, 409], `round ${i}`);
				const names = (await actionNames(id)).map((a: any) => a.action);
				assert.deepEqual([names.filter((n: string) => n === "invalidate").length, names.filter((n: string) => n === "return").length], [1, 1]);
			}
		});
		it("the publication gate: a returned revision is not released by the release route", async () => {
			const id = await card("approved");
			await review("rev-b", id, "return-approved", { reason: "stale" });
			const r = await call("POST", "/publish", { who: "principal", body: { ids: [id] } });
			assert.ok([403, 200, 409].includes(r.status));
			assert.equal((await S.school.run(() => db().reportCard.findUnique({ where: { id } }))).releasedRevisionId, null);
			assert.equal(await status(id), "returned");
		});
	});

	describe("reassignment authorization", () => {
		it("the Principal (explicit review_manage at ALL) reassigns; the original claim is preserved and the effective reviewer changes", async () => {
			const id = await card("under_review", "rev-a");
			const claim = (await actionNames(id)).find((a: any) => a.action === "claim");
			const r = await reassign("principal", id, user("rev-b"), "  Ada is on leave ");
			assert.equal(r.status, 200); assert.deepEqual([r.body.data.from, r.body.data.to], [user("rev-a"), user("rev-b")]);
			const all = await actionNames(id);
			assert.equal(JSON.stringify(all.find((a: any) => a.id === claim.id)), JSON.stringify(claim), "original claim row unchanged");
			const re = all.find((a: any) => a.action === "reassign");
			assert.deepEqual([re.actorId, re.reason, re.refersToActionId], [user("principal"), "Ada is on leave", claim.id]);
			assert.deepEqual(await effective(id), [user("rev-b")]);
			assert.equal(await status(id), "under_review");
		});
		it("review alone, a BRANCH manage grant and a view-only account cannot reassign, even for themselves", async () => {
			const id = await card("under_review", "rev-a");
			const was = await snapshot(id);
			for (const who of ["rev-a", "rev-b", "manage-branch", "viewer"]) assert.equal((await reassign(who, id, user("rev-b"))).status, 403, who);
			assert.equal(await snapshot(id), was);
		});
		it("School Admin's blanket access does not authorise reassignment; the same person with review_manage listed on a role does; their other review abilities are unchanged", async () => {
			const id = await card("under_review", "rev-a");
			const was = await snapshot(id);
			assert.equal((await reassign("school-admin", id, user("rev-b"))).status, 403);
			assert.equal(await snapshot(id), was);
			assert.equal((await reassign("admin-manager", id, user("rev-b"))).status, 200);
			assert.deepEqual(await effective(id), [user("rev-b")]);
			const sub = await card("submitted");
			const sWas = await snapshot(sub);
			assert.equal((await review("school-admin", sub, "claim")).status, 403, "PD-1: review is an explicit grant, blanket access is not one");
			assert.equal((await review("admin-manager", sub, "claim")).status, 403, "review_manage does not imply review");
			assert.equal(await snapshot(sub), sWas);
		});
		it("a refused caller cannot probe which accounts exist: the permission check comes before the target lookup", async () => {
			const id = await card("under_review");
			const a = await reassign("rev-a", id, user("rev-b")), b = await reassign("rev-a", id, randomUUID());
			assert.deepEqual([a.status, b.status], [403, 403]);
			assert.equal(a.body.message, b.body.message);
		});
	});

	describe("School Admin blanket access is not a review grant (PD-1)", () => {
		it("claim, approve, return and return-approved are refused (403) and write nothing; clarify too", async () => {
			const sub = await card("submitted"), rev = await card("under_review"), apr = await card("approved");
			const was = JSON.stringify([await snapshot(sub), await snapshot(rev), await snapshot(apr)]);
			assert.equal((await review("school-admin", sub, "claim")).status, 403);
			assert.equal((await review("school-admin", rev, "approve")).status, 403);
			assert.equal((await review("school-admin", rev, "return", { reason: "x" })).status, 403);
			assert.equal((await review("school-admin", apr, "return-approved", { reason: "x" })).status, 403);
			assert.equal((await review("school-admin", sub, "clarify", { message: "x" })).status, 403);
			assert.equal(JSON.stringify([await snapshot(sub), await snapshot(rev), await snapshot(apr)]), was);
		});
		it("the same person with review listed on another role at ALL reviews normally, and is a valid reassignment target; as a target without it they are ineligible (422)", async () => {
			const id = await card("under_review", "rev-a");
			const bad = await reassign("principal", id, user("school-admin"));
			assert.deepEqual([bad.status, bad.body.code], [422, "REPORT_CARD_REVIEWER_INELIGIBLE"]);
			assert.equal((await reassign("principal", id, user("admin-reviewer"))).status, 200);
			assert.deepEqual(await effective(id), [user("admin-reviewer")]);
			assert.equal((await review("admin-reviewer", id, "approve")).status, 200);
			const sub = await card("submitted");
			assert.equal((await review("admin-reviewer", sub, "claim")).status, 200);
		});
	});

	describe("reassignment targets are resolved on the server", () => {
		it("DTO: reviewer id must be a uuid, reason mandatory, and unknown fields (role, permission, scope, access) are rejected; nothing is written", async () => {
			const id = await card("under_review");
			const was = await snapshot(id);
			const u = randomUUID();
			const bad: unknown[] = [{}, { reviewerUserId: "nope", reason: "x" }, { reviewerUserId: u }, { reviewerUserId: u, reason: " " }, { reviewerUserId: u, reason: 7 },
				{ reviewerUserId: u, reason: "x", scope: "ALL" }, { reviewerUserId: u, reason: "x", permissions: [REVIEW] }, { reviewerUserId: u, reason: "x", role: "principal" }, { reviewerUserId: u, reason: "x", access: {} }, { reviewerUserId: u, reason: "x".repeat(501) }];
			for (const body of bad) assert.equal((await call("POST", `/${id}/review/reassign`, { who: "principal", body })).status, 400, JSON.stringify(body).slice(0, 70));
			assert.equal(await snapshot(id), was);
		});
		it("ineligible targets are refused with 422 and nothing is written: no account here, suspended staff, non-staff account, no review permission, view-only, no permissions", async () => {
			const id = await card("under_review", "rev-a");
			const was = await snapshot(id);
			for (const reviewerUserId of [randomUUID(), user("suspended"), user("guardian"), user("no-review-perm"), user("viewer"), user("nobody")]) {
				const r = await reassign("principal", id, reviewerUserId);
				assert.deepEqual([r.status, r.body.code], [422, "REPORT_CARD_REVIEWER_INELIGIBLE"], reviewerUserId);
			}
			assert.equal(await snapshot(id), was);
		});
		it("the target's grants are read from the server at the time of the request: revoking the permission, or suspending the account, makes them ineligible at once", async () => {
			const id = await card("under_review", "rev-a");
			assert.equal((await reassign("principal", id, user("rev-c"))).status, 200);
			assert.equal((await reassign("principal", id, user("rev-b"))).status, 200);
			await S.school.run(() => db().membership.update({ where: { id: members["rev-c"] }, data: { status: "suspended" } }));
			const was = await snapshot(id);
			const r = await reassign("principal", id, user("rev-c"));
			assert.deepEqual([r.status, r.body.code], [422, "REPORT_CARD_REVIEWER_INELIGIBLE"]);
			await S.school.run(async () => { await db().membership.update({ where: { id: members["rev-c"] }, data: { status: "active" } }); await db().schoolRolePermission.deleteMany({ where: { permissionKey: REVIEW, role: { name: "role-rev-c" } } }); });
			const r2 = await reassign("principal", id, user("rev-c"));
			assert.deepEqual([r2.status, r2.body.code], [422, "REPORT_CARD_REVIEWER_INELIGIBLE"]);
			assert.equal(await snapshot(id), was);
			await S.school.run(async () => { const role = await db().schoolRole.findFirst({ where: { name: "role-rev-c" } }); await db().schoolRolePermission.create({ data: { roleId: role.id, permissionKey: REVIEW, scope: "ALL" } }); });
		});
		it("assigning the current reviewer again is 409 and writes nothing", async () => {
			const id = await card("under_review", "rev-a");
			const was = await snapshot(id);
			const r = await reassign("principal", id, user("rev-a"));
			assert.deepEqual([r.status, r.body.code], [409, "REPORT_CARD_SAME_REVIEWER"]);
			assert.equal(await snapshot(id), was);
		});
		it("strict separation: the submitter cannot be assigned; when the school allows it, they can", async () => {
			const id = await card("under_review", "rev-a");
			await setStrict(true);
			try {
				const was = await snapshot(id);
				const r = await reassign("principal", id, user("submitter"));
				assert.deepEqual([r.status, r.body.code], [422, "REPORT_CARD_REVIEWER_INELIGIBLE"]);
				assert.equal(await snapshot(id), was);
			} finally { await setStrict(false); }
			assert.equal((await reassign("principal", id, user("submitter"))).status, 200);
		});
	});

	describe("only the effective assignee can approve or return afterwards", () => {
		it("former assignee refused on approve and return; repeated reassignment keeps one effective reviewer; only that reviewer succeeds", async () => {
			const id = await card("under_review", "rev-a");
			assert.equal((await reassign("principal", id, user("rev-b"))).status, 200);
			assert.equal((await reassign("principal", id, user("rev-c"))).status, 200);
			assert.deepEqual(await effective(id), [user("rev-c")]);
			const all = await actionNames(id);
			assert.deepEqual([all.filter((a: any) => a.action === "claim").length, all.filter((a: any) => a.action === "reassign").length], [3, 2]);
			const was = await snapshot(id);
			for (const who of ["rev-a", "rev-b"]) {
				const ap = await review(who, id, "approve"); assert.equal(ap.status, 403, `${who} approve`);
				assert.equal((await review(who, id, "return", { reason: "x" })).status, 403, `${who} return`);
			}
			assert.equal((await review("principal", id, "approve")).status, 403, "even the Principal who reassigned cannot approve on the reviewer's behalf");
			assert.equal(await snapshot(id), was);
			assert.equal((await review("rev-c", id, "approve")).status, 200);
			assert.equal((await open(id)).approvedById, user("rev-c"));
		});
		it("a reassigned reviewer can return it, and the earlier reviewer cannot", async () => {
			const id = await card("under_review", "rev-a");
			await reassign("principal", id, user("rev-b"));
			assert.equal((await review("rev-a", id, "return", { reason: "x" })).status, 403);
			assert.equal((await review("rev-b", id, "return", { reason: "needs a remark" })).status, 200);
			assert.equal(await status(id), "returned");
		});
	});

	describe("reassignment: wrong states", () => {
		it("not while submitted (nobody has claimed it), approved, returned or released: 409 and nothing written", async () => {
			const sub = await card("submitted"), apr = await card("approved"), ret = await card("under_review");
			await review("rev-a", ret, "return", { reason: "x" });
			const rel = await releasedCard();
			assert.equal(await status(rel), "released");
			for (const id of [sub, apr, ret, rel]) {
				const was = await snapshot(id);
				const r = await reassign("principal", id, user("rev-b"));
				assert.equal(r.status, 409, `${await status(id)}`);
				assert.equal(await snapshot(id), was);
			}
		});
	});

	describe("concurrency and audit", () => {
		it("approve and reassign at the same moment: exactly one outcome, a consistent record (6 rounds)", async () => {
			for (let i = 0; i < 6; i++) {
				const id = await card("under_review", "rev-a");
				const [ap, re] = await Promise.all([review("rev-a", id, "approve"), reassign("principal", id, user("rev-b"))]);
				const rev = await open(id), eff = await effective(id);
				if (ap.status === 200) { assert.equal(re.status, 409, `round ${i}`); assert.deepEqual([rev.status, eff], ["approved", [user("rev-a")]]); }
				else { assert.deepEqual([ap.status, re.status], [403, 200], `round ${i}`); assert.deepEqual([rev.status, eff], ["under_review", [user("rev-b")]]); }
			}
		});
		it("two managers reassigning at the same moment: both applied one after the other, one reviewer in force", async () => {
			const id = await card("under_review", "rev-a");
			const out = await Promise.all([reassign("principal", id, user("rev-b")), reassign("admin-manager", id, user("rev-c"))]);
			assert.deepEqual(out.map(o => o.status), [200, 200]);
			assert.equal((await effective(id)).length, 1);
			const all = await actionNames(id);
			assert.deepEqual([all.filter((a: any) => a.action === "claim").length, all.filter((a: any) => a.action === "reassign").length], [3, 2]);
		});
		it("each successful action writes exactly one audit event in its own transaction; a refusal writes none", async () => {
			const id = await card("under_review", "rev-a");
			const base = await outboxCount();
			await reassign("rev-b", id, user("rev-c"));
			await reassign("principal", id, randomUUID());
			assert.equal(await outboxCount(), base, "refusals leave no audit event");
			assert.equal((await reassign("principal", id, user("rev-b"))).status, 200);
			assert.equal(await outboxCount(), base + 1);
			const ev = await S.school.run(async () => (await db().auditOutbox.findMany({ orderBy: { createdAt: "desc" }, take: 1 }))[0].payload);
			assert.deepEqual([ev.action, ev.userId, ev.newValue.to, ev.newValue.from], ["report_cards.reassigned", user("principal"), user("rev-b"), user("rev-a")]);
		});
	});

	describe("families never see the review", () => {
		it("a family account cannot call any review route, and the family card of a card under review is not found", async () => {
			const id = await card("under_review", "rev-a");
			await reassign("principal", id, user("rev-b"));
			const was = await snapshot(id);
			for (const verb of ["claim", "approve"]) assert.equal((await review("guardian", id, verb)).status, 403);
			assert.equal((await reassign("guardian", id, user("rev-c"))).status, 403);
			assert.equal(await snapshot(id), was);
			const fam = await call("GET", `/${id}`, { who: "guardian" });
			assert.ok([403, 404].includes(fam.status));
			assert.ok(!/reassign|invalidate|claim|reviewer|approvedBy/i.test(JSON.stringify(fam.body)));
		});
	});
});
