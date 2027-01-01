/*
| R2.2 piece 5 (REM-013): the report card routes over HTTP, through the REAL middleware stack, on a populated tenant schema.
|
| WHAT IS REAL: the report-cards router, resolveTenant (host -> public School row -> tenant schema), validateTenantOwnership, authenticate (a real signed JWT),
| requireTenant, requirePermission (the AccessService reads the membership, roles and scopes from the tenant schema), the use cases, repositories and the
| generated Prisma client, over a real socket. WHAT IS NOT: the Express app of app.ts (it needs Redis and the rate limiter), so the same middleware is mounted in the
| same order on a small app; the school's public row is written to the disposable test database.
|
| The school: class JSS 1 (main branch) with students A, B, C, all three cards released once; card C then withdrawn; card A amended (an open draft revision exists).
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
import { db, generateCards, releaseAll, seedSource, Source, wire, NOW } from "./source-fixture";
import { approveCards } from "./helpers";

const SUB = `rc${randomBytes(3).toString("hex")}`;
const ACTOR = { userId: "publisher-1" };

describe("report card routes over HTTP (real middleware, populated tenant schema)", { skip: dbTestsEnabled ? false : skipReason }, () => {
	let S: Source, server: http.Server, port: number, cards: { a: string; b: string; c: string };
	const tokens: Record<string, string> = {};
	let otherSchoolToken = "";

	/** The public tables exist in CI (prisma migrate deploy). A developer's disposable test database may not have them yet, see the note in the verification record. */
	async function publicSchoolRow(schoolId: string, schemaName: string, subdomain: string, email: string) {
		const { prisma } = await import("../../src/infrastructure/database/prisma/prisma.client");
		await prisma.school.create({ data: { id: schoolId, name: "HTTP School", subdomain, email, status: "active", isActive: true, schemaName, schemaProvisionedAt: new Date() } as any });
	}

	/** One person: a membership in the school with one role that holds the given permissions. */
	async function person(label: string, persona: "STAFF" | "STUDENT" | "GUARDIAN", entityId: string, perms: Record<string, "ALL" | "BRANCH" | "ASSIGNED" | "OWN">, branches: string[] = []) {
		const d = db(), userId = `user-${label}`;
		const role = await d.schoolRole.create({ data: { name: `role-${label}`, kind: "CUSTOM", persona, permissions: { create: Object.entries(perms).map(([permissionKey, scope]) => ({ permissionKey, scope })) } } });
		const m = await d.membership.create({ data: { userId, persona, personaEntityId: entityId, roles: { create: [{ roleId: role.id }] } } });
		for (const branchId of branches) await d.staffBranch.create({ data: { staffId: entityId, branchId } });
		const { TokenService } = await import("../../src/shared/services/token.service");
		tokens[label] = new TokenService().generateAccessToken({ sub: userId, tid: S.school.schoolId, mid: m.id, mcp: false });
	}

	before(async () => {
		S = await seedSource({ englishSheet: "none" });
		const t = wire();
		const ids = await generateCards(S, t);
		const byStudent = await S.school.run(async () => new Map<string, string>((await db().reportCard.findMany({ where: { id: { in: ids } }, select: { id: true, studentId: true } })).map((c: any) => [c.studentId, c.id])));
		cards = { a: byStudent.get(S.students.a)!, b: byStudent.get(S.students.b)!, c: byStudent.get(S.students.c)! };
		assert.ok((await releaseAll(S, t, ids)).outcomes.every((o: any) => o.ok));
		await S.school.run(async () => {
			await t.lifecycle.withdraw({ cardId: cards.c, reason: "Wrong term", actor: ACTOR, now: NOW });
			await t.lifecycle.amend({ cardId: cards.a, reason: "Remark typo", actor: ACTOR, now: NOW });
		});

		await S.school.run(async () => {
			const d = db();
			const other = (await d.branch.create({ data: { name: "Annex", code: "ANX" } })).id as string;
			const staff = async (n: string) => (await d.staff.create({ data: { firstName: n, lastName: "Staff" } })).id as string;
			const guardian = async (n: string, studentId: string) => {
				const g = await d.guardian.create({ data: { firstName: n, lastName: "Parent", email: `${n}@x.com` } });
				await d.studentGuardian.create({ data: { guardianId: g.id, studentId, relation: "mother", isPrimary: false } });
				return g.id as string;
			};
			await person("override", "STAFF", await staff("Override"), { "report_cards.view": "ALL", "report_cards.publish": "ALL", "report_cards.publish_incomplete": "ALL" });
			await person("admin", "STAFF", await staff("Admin"), { "report_cards.view": "ALL", "report_cards.generate": "ALL", "report_cards.publish": "ALL" });
			await person("viewer", "STAFF", await staff("Viewer"), { "report_cards.view": "ALL" });
			await person("branch-main", "STAFF", await staff("BM"), { "report_cards.view": "BRANCH" }, [S.branchId]);
			await person("branch-other", "STAFF", await staff("BO"), { "report_cards.view": "BRANCH" }, [other]);
			await person("nobody", "STAFF", await staff("Nobody"), {});
			await person("guardian-a", "GUARDIAN", await guardian("Gina", S.students.a), { "report_cards.view": "OWN" });
			await person("guardian-b", "GUARDIAN", await guardian("Bayo", S.students.b), { "report_cards.view": "OWN" });
			await person("guardian-c", "GUARDIAN", await guardian("Chika", S.students.c), { "report_cards.view": "OWN" });
			await person("student-a", "STUDENT", S.students.a, { "report_cards.view": "OWN" });
		});

		// the public school row (the pg client is separate from the tenant client on purpose: public data is not tenant data)
		const guard = new Pool({ connectionString: testDatabaseUrl, max: 1 });
		try { await guard.query("SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='School'").then(r => { if (!r.rowCount) throw new Error("the public schema is not migrated in this test database (npm run prisma:migrate:deploy:public)"); }); } finally { await guard.end(); }
		await publicSchoolRow(S.school.schoolId, S.school.schemaName, SUB, `${SUB}@x.com`);
		const { TokenService } = await import("../../src/shared/services/token.service");
		otherSchoolToken = new TokenService().generateAccessToken({ sub: "user-admin", tid: randomUUID(), mid: "x", mcp: false });

		const { resolveTenant, validateTenantOwnership } = await import("../../src/infrastructure/middleware/tenant-resolver.middleware");
		const { optionalAuthenticate } = await import("../../src/infrastructure/middleware/auth.middleware");
		const { errorHandler } = await import("../../src/infrastructure/middleware/error-handler.middleware");
		const { default: router } = await import("../../src/modules/report-cards/routes/report-card.routes");
		const { initContainer } = await import("../../src/container");
		initContainer();
		const app = express();
		app.use(express.json()); app.use(cookieParser());
		app.use(optionalAuthenticate); app.use(resolveTenant); app.use(validateTenantOwnership);   // the order of app.ts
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
	const data = (r: { body: any }) => r.body.data ?? r.body;

	describe("authentication and tenant resolution", () => {
		it("no token: 401", async () => assert.equal((await call("GET", "/")).status, 401));
		it("a garbage token: 401", async () => assert.equal((await call("GET", "/", { token: "not-a-jwt" })).status, 401));
		it("an unknown school host: 404 and nothing is read", async () => assert.equal((await call("GET", "/", { who: "admin", host: "nosuchschool.localhost" })).status, 404));
		it("the platform host has no school context: 400", async () => assert.equal((await call("GET", "/", { who: "admin", host: "localhost" })).status, 400));
		it("a token bound to another school cannot be used on this school's host: 403", async () => assert.equal((await call("GET", "/", { token: otherSchoolToken })).status, 403));
		it("a signed-in person with no report card permission: 403", async () => assert.equal((await call("GET", "/", { who: "nobody" })).status, 403));
	});

	describe("permission and scope on the staff side", () => {
		it("the list: admin sees all three cards", async () => {
			const r = await call("GET", "/?limit=50", { who: "admin" });
			assert.equal(r.status, 200);
			assert.equal((data(r).items ?? data(r)).length, 3);
		});
		it("the card: staff see the working card, including the open amendment draft state (not a family projection)", async () => {
			const r = await call("GET", `/${cards.a}`, { who: "admin" });
			assert.equal(r.status, 200);
			assert.ok("stale" in data(r) && "can" in data(r), "staff projection carries workflow fields");
		});
		it("publish needs report_cards.publish: a viewer gets 403, and nothing changes", async () => {
			const before = await S.school.run(() => db().reportCard.count({ where: { releasedRevisionId: { not: null } } }));
			assert.equal((await call("POST", "/publish", { who: "viewer", body: { ids: [cards.b] } })).status, 403);
			assert.equal(await S.school.run(() => db().reportCard.count({ where: { releasedRevisionId: { not: null } } })), before);
		});
		it("generate needs report_cards.generate: a viewer gets 403", async () => assert.equal((await call("POST", "/generate", { who: "viewer", body: { classId: S.classId } })).status, 403));
		it("BRANCH scope: staff of the class's branch see its card; staff of another branch get 404 (not 403: the card is not even revealed)", async () => {
			assert.equal((await call("GET", `/${cards.b}`, { who: "branch-main" })).status, 200);
			assert.equal((await call("GET", `/${cards.b}`, { who: "branch-other" })).status, 404);
			assert.equal((await call("GET", `/${cards.b}/history`, { who: "branch-other" })).status, 404);
			const list = await call("GET", "/?limit=50", { who: "branch-other" });
			assert.equal((data(list).items ?? data(list)).length, 0, "branch isolation in the list");
		});
		it("BRANCH scope on the class overview: another branch's staff are refused", async () => {
			assert.equal((await call("GET", `/overview?classId=${S.classId}&termId=${S.termId}`, { who: "branch-other" })).status, 403);
			assert.equal((await call("GET", `/overview?classId=${S.classId}&termId=${S.termId}`, { who: "branch-main" })).status, 200);
		});
		it("validation: a malformed id or body is refused before any work", async () => {
			assert.ok([400, 404].includes((await call("GET", "/not-a-uuid", { who: "admin" })).status));
			assert.equal((await call("POST", "/publish", { who: "admin", body: {} })).status, 400);
		});
	});

	describe("family: ownership, the released pointer, history and the family/staff boundary", () => {
		it("a guardian sees the card of THEIR child, from the released revision", async () => {
			const r = await call("GET", `/${cards.b}`, { who: "guardian-b" });
			assert.equal(r.status, 200);
			assert.equal(data(r).student.id, S.students.b);
			assert.equal(data(r).status, "published");
		});
		it("another family's child: 404 (ownership), for the card, its history and its preview", async () => {
			for (const p of [`/${cards.b}`, `/${cards.b}/history`, `/${cards.b}/preview`]) assert.equal((await call("GET", p, { who: "guardian-a" })).status, 404, p);
			assert.equal((await call("GET", `/${cards.b}/pdf`, { who: "guardian-a" })).status, 403, "the PDF route is plan-gated (report_cards.pdf) before ownership is reached; the PDF archive is R2.4");
		});
		it("the list of a guardian holds only their own child's released card", async () => {
			const r = await call("GET", "/?limit=50", { who: "guardian-b" });
			const rows = data(r).items ?? data(r);
			assert.deepEqual(rows.map((x: any) => x.student.id), [S.students.b]);
		});
		it("a student sees only their own card", async () => {
			assert.equal((await call("GET", `/${cards.a}`, { who: "student-a" })).status, 200);
			assert.equal((await call("GET", `/${cards.b}`, { who: "student-a" })).status, 404);
		});
		it("an amendment in preparation is invisible: the family still reads released revision 1, and the history lists only released versions", async () => {
			const card = data(await call("GET", `/${cards.a}`, { who: "guardian-a" }));
			assert.equal(card.amended, false, "revision 1 is the original, not an amendment");
			const h = data(await call("GET", `/${cards.a}/history`, { who: "guardian-a" }));
			assert.equal(h.current, 1); assert.deepEqual(h.versions.map((v: any) => [v.revision, v.current]), [[1, true]]);
		});
		it("a withdrawn card: the card and its history are gone for the family (404)", async () => {
			assert.equal((await call("GET", `/${cards.c}`, { who: "guardian-c" })).status, 404);
			assert.equal((await call("GET", `/${cards.c}/history`, { who: "guardian-c" })).status, 404, "a withdrawn revision is not part of the family history, so there is nothing to show");
			assert.equal((await call("GET", "/?limit=50", { who: "guardian-c" })).body.data.length ?? 0, 0, "and it is not in their list");
		});
		it("the family projection never carries workflow or internal fields (hand-listed projection)", async () => {
			const raw = JSON.stringify([data(await call("GET", `/${cards.a}`, { who: "guardian-a" })), data(await call("GET", `/${cards.a}/history`, { who: "guardian-a" }))]);
			for (const secret of ["unpublishReason", "openRevision", "releasedRevisionId", "withdrawn", "Remark typo", "reason", "contentHash", "preparedBy", "releasedBy", "actions", "\"stale\""]) assert.ok(!raw.includes(secret), `family response must not contain ${secret}`);
		});
		it("family cannot publish, withdraw or regenerate", async () => {
			for (const [m, p, b] of [["POST", "/publish", { ids: [cards.b] }], ["POST", "/unpublish", { ids: [cards.b], reason: "x" }], ["POST", "/generate", { classId: S.classId }]] as const) assert.equal((await call(m, p, { who: "guardian-b", body: b })).status, 403, p);
			assert.equal((await call("GET", `/overview?classId=${S.classId}`, { who: "guardian-b" })).status, 403, "the class overview is staff only");
		});
	});

	describe("the current released pointer moves when a new revision is released", () => {
		it("after the amendment is released through the route, revision 2 is current and revision 1 stays in the history as superseded", async () => {
			const unapproved = await call("POST", "/publish", { who: "admin", body: { ids: [cards.a, cards.c] } });
			assert.equal(unapproved.status, 200); assert.equal(data(unapproved).published, 0);
			assert.deepEqual(data(unapproved).results.map((r: any) => r.reason), ["not_approved", "not_approved"], "a draft cannot be published through the route: it must be submitted, reviewed and approved first");
			assert.match(data(unapproved).results[0].detail[0], /draft.*approved/);
			assert.equal(data(await call("GET", `/${cards.a}/history`, { who: "guardian-a" })).current, 1, "a refused release moves nothing");
			await S.school.run(() => approveCards(wire().lifecycle, [cards.a, cards.c]));
			const blocked = await call("POST", "/publish", { who: "admin", body: { ids: [cards.a] } });
			assert.equal(blocked.status, 200, JSON.stringify(blocked.body));
			assert.equal(data(blocked).published, 0); assert.equal(data(blocked).results[0].reason, "blocked", "all subjects are required unless the publisher says otherwise");
			assert.equal(data(await call("GET", `/${cards.a}/history`, { who: "guardian-a" })).current, 1, "a blocked release moves nothing");
			assert.equal((await call("POST", "/publish", { who: "admin", body: { ids: [cards.a], allowMissing: true } })).status, 403, "the override needs report_cards.publish_incomplete");
			// a class is released as a whole: the amended card A and the re-opened (withdrawn) card C go together; B is still released
			const r = await call("POST", "/publish", { who: "override", body: { ids: [cards.a, cards.c], allowMissing: true } });
			assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(data(r).published, 2, JSON.stringify(r.body));
			const h = data(await call("GET", `/${cards.a}/history`, { who: "guardian-a" }));
			assert.equal(h.current, 2);
			assert.deepEqual(h.versions.map((v: any) => [v.revision, v.current]).sort(), [[1, false], [2, true]]);
			assert.equal(data(await call("GET", `/${cards.a}`, { who: "guardian-a" })).amended, true);
		});
	});
});
