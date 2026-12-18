/*
| R2.3 piece 4 (owner review): approved-only release over HTTP, through the REAL middleware stack and TWO real tenant schemas.
| Lifecycle steps (submit, claim, approve, return) also go through the real router. Cross-tenant: a publisher of school A can neither release nor change
| anything of school B, and B's revisions, pointers, actions and release records stay byte-identical.
*/
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import cookieParser from "cookie-parser";
import { Pool } from "pg";
import { randomBytes } from "node:crypto";
import { dbTestsEnabled, skipReason, testDatabaseUrl } from "../helpers/test-database";
import { db, generateCards, seedSource, Source, wire } from "./source-fixture";

interface Tenant { S: Source; sub: string; cards: { a: string; b: string; c: string }; tokens: Record<string, string> }

describe("approved-only release over HTTP, two real tenants", { skip: dbTestsEnabled ? false : skipReason }, () => {
	let server: http.Server, port: number;
	let A: Tenant, B: Tenant;

	async function tenant(): Promise<Tenant> {
		const S = await seedSource({ englishSheet: "none" });
		const sub = `ra${randomBytes(3).toString("hex")}`;
		const ids = await generateCards(S, wire());
		const byStudent = await S.school.run(async () => new Map<string, string>((await db().reportCard.findMany({ where: { id: { in: ids } }, select: { id: true, studentId: true } })).map((c: any) => [c.studentId, c.id])));
		const t: Tenant = { S, sub, cards: { a: byStudent.get(S.students.a)!, b: byStudent.get(S.students.b)!, c: byStudent.get(S.students.c)! }, tokens: {} };
		const { prisma } = await import("../../src/infrastructure/database/prisma/prisma.client");
		await prisma.school.create({ data: { id: S.school.schoolId, name: `School ${sub}`, subdomain: sub, email: `${sub}@x.com`, status: "active", isActive: true, schemaName: S.school.schemaName, schemaProvisionedAt: new Date() } as any });
		const { TokenService } = await import("../../src/shared/services/token.service");
		await S.school.run(async () => {
			const d = db();
			const person = async (label: string, persona: "STAFF" | "GUARDIAN", entityId: string, perms: Record<string, "ALL" | "OWN">) => {
				const userId = `user-${label}`;
				const role = await d.schoolRole.create({ data: { name: `role-${label}`, kind: "CUSTOM", persona, permissions: { create: Object.entries(perms).map(([permissionKey, scope]) => ({ permissionKey, scope })) } } });
				const m = await d.membership.create({ data: { userId, persona, personaEntityId: entityId, roles: { create: [{ roleId: role.id }] } } });
				t.tokens[label] = new TokenService().generateAccessToken({ sub: userId, tid: S.school.schoolId, mid: m.id, mcp: false });
			};
			const staff = async (n: string) => (await d.staff.create({ data: { firstName: n, lastName: "Staff" } })).id as string;
			await person("preparer", "STAFF", await staff("P"), { "report_cards.view": "ALL", "report_cards.generate": "ALL" });
			await person("reviewer", "STAFF", await staff("R"), { "report_cards.view": "ALL", "report_cards.review": "ALL" });
			await person("publisher", "STAFF", await staff("U"), { "report_cards.view": "ALL", "report_cards.publish": "ALL", "report_cards.publish_incomplete": "ALL" });
			await person("viewer", "STAFF", await staff("V"), { "report_cards.view": "ALL" });
			const g = await d.guardian.create({ data: { firstName: "Gina", lastName: "Parent", email: `g-${sub}@x.com` } });
			await d.studentGuardian.create({ data: { guardianId: g.id, studentId: S.students.a, relation: "mother", isPrimary: false } });
			await person("guardian-a", "GUARDIAN", g.id, { "report_cards.view": "OWN" });
		});
		return t;
	}

	before(async () => {
		A = await tenant(); B = await tenant();
		const guard = new Pool({ connectionString: testDatabaseUrl, max: 1 });
		try { await guard.query("SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='School'").then(r => { if (!r.rowCount) throw new Error("the public schema is not migrated in this test database"); }); } finally { await guard.end(); }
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
		for (const t of [A, B]) { await prisma.school.deleteMany({ where: { id: t.S.school.schoolId } }).catch(() => undefined); await t?.S.school.drop(); }
		const { disposeContainer } = await import("../../src/container");
		await disposeContainer().catch(() => undefined);
		const { redisConnection } = await import("../../src/infrastructure/jobs/connection");
		redisConnection.disconnect();
	});

	const call = (t: Tenant, method: string, path: string, o: { who?: string; token?: string; body?: unknown; host?: string } = {}) => new Promise<{ status: number; body: any }>((resolve, reject) => {
		const payload = o.body === undefined ? undefined : JSON.stringify(o.body);
		const token = o.token ?? (o.who ? t.tokens[o.who] : undefined);
		const req = http.request({ host: "127.0.0.1", port, method, path: `/api/v1/report-cards${path}`, headers: {
			host: o.host ?? `${t.sub}.localhost`, ...(token ? { authorization: `Bearer ${token}` } : {}), ...(payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}) } }, res => {
			let raw = ""; res.on("data", c => (raw += c));
			res.on("end", () => { let body: any = raw; try { body = JSON.parse(raw); } catch { /* not json */ } resolve({ status: res.statusCode!, body }); });
		});
		req.on("error", reject); if (payload) req.write(payload); req.end();
	});
	const data = (r: { body: any }) => r.body.data ?? r.body;
	const ids = (t: Tenant) => [t.cards.a, t.cards.b, t.cards.c];
	const submit = async (t: Tenant, id: string) => assert.equal((await call(t, "POST", `/${id}/review/submit`, { who: "preparer", body: {} })).status, 200);
	const claim = async (t: Tenant, id: string) => assert.equal((await call(t, "POST", `/${id}/review/claim`, { who: "reviewer", body: {} })).status, 200);
	const approve = async (t: Tenant, id: string) => assert.equal((await call(t, "POST", `/${id}/review/approve`, { who: "reviewer", body: {} })).status, 200);
	const publish = (t: Tenant, who: string, list: string[]) => call(t, "POST", "/publish", { who, body: { ids: list, allowMissing: true } });
	const state = (t: Tenant) => t.S.school.run(async () => JSON.stringify({
		cards: await db().reportCard.findMany({ orderBy: { id: "asc" } }),
		revisions: await db().reportCardRevision.findMany({ orderBy: { id: "asc" } }),
		actions: await db().reportCardAction.findMany({ orderBy: { id: "asc" } }),
		releases: await db().reportRelease.findMany({ orderBy: { id: "asc" } }),
	}));
	const statuses = (t: Tenant) => t.S.school.run(async () => (await db().reportCardRevision.findMany({ where: { reportCardId: { in: ids(t) } }, orderBy: { id: "asc" } })).map((r: any) => r.status));

	it("unapproved states are refused over HTTP with a stable reason and nothing is written: draft, submitted, under_review, returned", async () => {
		const [a, b, c] = ids(A);
		let before = await state(A);
		const draft = await publish(A, "publisher", ids(A));
		assert.equal(draft.status, 200); assert.equal(data(draft).published, 0);
		assert.ok(data(draft).results.every((r: any) => r.ok === false && r.reason === "not_approved"));
		assert.equal(await state(A), before);

		for (const id of ids(A)) await submit(A, id);
		before = await state(A);
		const submitted = await publish(A, "publisher", ids(A));
		assert.equal(data(submitted).published, 0);
		assert.ok(data(submitted).results.every((r: any) => r.reason === "not_approved" && /submitted/.test(r.detail.join(" "))));
		assert.equal(await state(A), before);

		for (const id of ids(A)) await claim(A, id);
		before = await state(A);
		const reviewing = await publish(A, "publisher", ids(A));
		assert.ok(data(reviewing).results.every((r: any) => r.reason === "not_approved" && /under_review/.test(r.detail.join(" "))));
		assert.equal(await state(A), before);

		const ret = await call(A, "POST", `/${a}/review/return`, { who: "reviewer", body: { reason: "fix the remark please" } });
		assert.equal(ret.status, 200, JSON.stringify(ret.body));
		const returned = await publish(A, "publisher", [a]);
		assert.equal(data(returned).published, 0);
		assert.equal(data(returned).results.find((r: any) => r.id === a).reason, "not_approved");
		assert.ok(!(await statuses(A)).includes("released"));
		void b; void c;
	});

	it("an approved revision cannot be released without report_cards.publish (viewer, preparer, reviewer all 403), and nothing changes", async () => {
		await call(A, "POST", `/${A.cards.a}/review/correct`, { who: "preparer", body: {} });
		for (const id of ids(A)) {
			const r = await call(A, "GET", `/${id}`, { who: "viewer" });
			assert.equal(r.status, 200);
		}
		const open = await A.S.school.run(async () => (await db().reportCardRevision.findMany({ where: { reportCardId: { in: ids(A) }, status: { in: ["draft", "submitted", "under_review"] } } })).map((r: any) => [r.reportCardId, r.status]));
		for (const [id, st] of open as [string, string][]) { if (st === "draft") await submit(A, id); if (st !== "under_review") await claim(A, id); }
		for (const id of ids(A)) await approve(A, id);
		assert.equal((await statuses(A)).filter(x => x === "approved").length, 3);
		const before = await state(A);
		for (const who of ["viewer", "preparer", "reviewer"]) {
			const r = await publish(A, who, ids(A));
			assert.equal(r.status, 403, who);
		}
		assert.equal(await state(A), before);
	});

	it("tenant isolation: a publisher of school A cannot release or touch the approved cards of school B", async () => {
		for (const id of ids(B)) { await submit(B, id); await claim(B, id); await approve(B, id); }
		const before = await state(B), beforeA = await state(A);
		const crossHost = await call(B, "POST", "/publish", { token: A.tokens.publisher, body: { ids: ids(B), allowMissing: true } });
		assert.equal(crossHost.status, 403, "A's token on B's host is refused by tenant ownership");
		const wrongSchema = await call(A, "POST", "/publish", { who: "publisher", body: { ids: ids(B), allowMissing: true } });
		assert.equal(wrongSchema.status, 200);
		assert.equal(data(wrongSchema).published, 0);
		assert.ok(data(wrongSchema).results.every((r: any) => r.ok === false), "B's card ids are unknown inside school A");
		for (const [path, body] of [[`/${B.cards.a}/review/return-approved`, { reason: "attack" }], [`/${B.cards.a}/review/claim`, {}], [`/${B.cards.a}/review/recall`, {}]] as const) {
			assert.equal((await call(B, "POST", path, { token: A.tokens.reviewer, body })).status, 403, path);
			assert.notEqual((await call(A, "POST", path, { who: "reviewer", body })).status, 200, path);
		}
		assert.equal(await state(B), before, "school B's revisions, pointers, actions and release records are unchanged");
		assert.equal(await state(A), beforeA, "school A is unchanged too");
		assert.deepEqual(await statuses(B), ["approved", "approved", "approved"]);
	});

	it("an authorized publisher releases a fully approved class: response shape, released pointer, family visibility and privacy", async () => {
		const guardianBefore = await call(B, "GET", `/${B.cards.a}`, { who: "guardian-a" });
		assert.equal(guardianBefore.status, 404, "nothing is visible to the family before release");
		const r = await publish(B, "publisher", ids(B));
		assert.equal(r.status, 200, JSON.stringify(r.body));
		const body = data(r);
		assert.deepEqual(Object.keys(body).sort(), ["guardiansTold", "notifyError", "published", "results"]);
		assert.equal(body.published, 3);
		assert.ok(body.results.every((x: any) => x.ok === true && typeof x.id === "string"));
		const rows = await B.S.school.run(async () => ({ cards: await db().reportCard.findMany({ where: { id: { in: ids(B) } } }), revs: await db().reportCardRevision.findMany({ where: { reportCardId: { in: ids(B) } } }), rel: await db().reportRelease.count() }));
		assert.equal(rows.rel, 1);
		for (const c of rows.cards) {
			const rev = rows.revs.find((x: any) => x.id === c.releasedRevisionId);
			assert.equal(rev.status, "released"); assert.equal(c.openRevisionId, null);
		}
		const fam = await call(B, "GET", `/${B.cards.a}`, { who: "guardian-a" });
		assert.equal(fam.status, 200, JSON.stringify(fam.body));
		const hist = await call(B, "GET", `/${B.cards.a}/history`, { who: "guardian-a" });
		assert.equal(hist.status, 200);
		const text = JSON.stringify([fam.body, hist.body]);
		assert.ok(!/approvedBy|approvedAt|submittedBy|reviewer|claimedBy|contentHash|clarif|internal|"action"|under_review|"approved"/i.test(text), text.slice(0, 400));
		const again = await publish(B, "publisher", ids(B));
		assert.equal(data(again).published, 0);
		assert.equal(await B.S.school.run(() => db().reportRelease.count()), 1, "a second publish of released cards adds no release");
		assert.ok(!(await statuses(A)).includes("released"), "school A released nothing");
	});
});
