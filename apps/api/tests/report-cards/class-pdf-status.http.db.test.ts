/*
| R2.4 S1: class PDF job status polling over HTTP through the REAL middleware stack, a REAL tenant schema (PostgreSQL) and the REAL BullMQ queue (Redis).
| Two schools. School S: JSS 1 (main branch, class teacher T1) and JSS 2 (Annex branch, class teacher T2). School Other has its own class and a job.
| Jobs are enqueued with the production id builder; no worker runs, so every job stays "queued".
*/
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import cookieParser from "cookie-parser";
import { asValue } from "awilix";
import { Pool } from "pg";
import { randomBytes, randomUUID } from "node:crypto";
import { dbTestsEnabled, skipReason, testDatabaseUrl } from "../helpers/test-database";
import { addClass, db, seedSource, Source } from "./source-fixture";
import { classPdfJobId } from "../../src/modules/report-cards/services/class-pdf-job-id";

const SUB = `ps${randomBytes(3).toString("hex")}`;
const HASH = "0123456789abcdef";

describe("class PDF status over HTTP (real middleware, real tenant schema, real BullMQ)", { skip: dbTestsEnabled ? false : skipReason }, () => {
	let S: Source, Other: Source, server: http.Server, port: number, redisUp = false;
	const tokens: Record<string, string> = {};
	const c = {} as { c1: string; c2: string; annex: string; t1: string; t2: string };
	const id = {} as Record<"c1" | "c2" | "foreign" | "foreignSameIds", string>;
	let planAllows = true;
	let lookups = 0;

	const scope = (s: Source, classId: string, over: Record<string, string> = {}) => ({ schoolId: s.school.schoolId, tenantSchema: s.school.schemaName, termId: s.termId, classId, template: "classic", include: "published", contentHash: HASH, ...over });
	const dataOf = (x: ReturnType<typeof scope>) => ({ schoolId: x.schoolId, tenantSchema: x.tenantSchema, termId: x.termId, classId: x.classId, include: x.include as "published" });

	before(async () => {
		const { redisConnection } = await import("../../src/infrastructure/jobs/connection");
		try { await redisConnection.connect(); redisUp = (await redisConnection.ping()) === "PONG"; } catch (e) { if (process.env.CI) throw new Error(`Redis is required in CI for the R2.4 S1 tests: ${(e as Error).message}`); }
		if (!redisUp) return;
		S = await seedSource({ englishSheet: "none" });
		Other = await seedSource({ englishSheet: "none" });
		await S.school.run(async () => {
			const d = db();
			c.annex = (await d.branch.create({ data: { name: "Annex", code: "ANX" } })).id;
			c.t1 = (await d.staff.create({ data: { firstName: "Tee", lastName: "One" } })).id;
			c.t2 = (await d.staff.create({ data: { firstName: "Tee", lastName: "Two" } })).id;
			await d.class.update({ where: { id: S.classId }, data: { classTeacherId: c.t1 } });
		});
		c.c1 = S.classId;
		c.c2 = (await addClass(S, "JSS 2", "00000000-0000-4000-8000-0000000000c2")).classId;
		await S.school.run(async () => { await db().class.update({ where: { id: c.c2 }, data: { branchId: c.annex, classTeacherId: c.t2 } }); });

		const { enqueueClassPdf, classPdfQueue } = await import("../../src/infrastructure/jobs/queues/class-pdf.queue");
		const jobs: [keyof typeof id, ReturnType<typeof scope>][] = [["c1", scope(S, c.c1)], ["c2", scope(S, c.c2)], ["foreign", scope(Other, Other.classId)]];
		for (const [k, sc] of jobs) { id[k] = classPdfJobId(sc); await enqueueClassPdf(id[k], dataOf(sc)); }
		const original = classPdfQueue.getJob.bind(classPdfQueue);
		(classPdfQueue as any).getJob = (...a: Parameters<typeof original>) => { lookups++; return original(...a); };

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
			await person("admin", "STAFF", await staff("Admin"), { "report_cards.view": "ALL" });
			await person("branch-main", "STAFF", await staff("BM"), { "report_cards.view": "BRANCH" }, [S.branchId]);
			await person("branch-annex", "STAFF", await staff("BA"), { "report_cards.view": "BRANCH" }, [c.annex]);
			await person("branch-none", "STAFF", await staff("BN"), { "report_cards.view": "BRANCH" });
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
		await prisma.school.create({ data: { id: S.school.schoolId, name: "Status School", subdomain: SUB, email: `${SUB}@x.com`, status: "active", isActive: true, schemaName: S.school.schemaName, schemaProvisionedAt: new Date() } as any });
		const { resolveTenant, validateTenantOwnership } = await import("../../src/infrastructure/middleware/tenant-resolver.middleware");
		const { optionalAuthenticate } = await import("../../src/infrastructure/middleware/auth.middleware");
		const { errorHandler } = await import("../../src/infrastructure/middleware/error-handler.middleware");
		const { default: router } = await import("../../src/modules/report-cards/routes/report-card.routes");
		const { initContainer, container } = await import("../../src/container");
		initContainer();
		container.register({ entitlementsService: asValue({ checkFeature: async (_s: string, key: string) => ({ allowed: key === "report_cards.pdf" ? planAllows : true }) }) });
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
		const { redisConnection } = await import("../../src/infrastructure/jobs/connection");
		const { classPdfQueue } = await import("../../src/infrastructure/jobs/queues/class-pdf.queue");
		if (redisUp) for (const j of Object.values(id)) await classPdfQueue.remove(j).catch(() => undefined);
		await classPdfQueue.close().catch(() => undefined);
		if (redisUp) {
			const { prisma } = await import("../../src/infrastructure/database/prisma/prisma.client");
			await prisma.school.deleteMany({ where: { id: S.school.schoolId } }).catch(() => undefined);
			await S?.school.drop(); await Other?.school.drop();
			const { disposeContainer } = await import("../../src/container");
			await disposeContainer().catch(() => undefined);
		}
		redisConnection.disconnect();
	});

	const call = (path: string, who?: string) => new Promise<{ status: number; raw: string; body: any }>((resolve, reject) => {
		const req = http.request({ host: "127.0.0.1", port, method: "GET", path: `/api/v1/report-cards${path}`, headers: { host: `${SUB}.localhost`, ...(who ? { authorization: `Bearer ${tokens[who]}` } : {}) } }, res => {
			let raw = ""; res.on("data", x => (raw += x));
			res.on("end", () => { let body: any = raw; try { body = JSON.parse(raw); } catch { /* not json */ } resolve({ status: res.statusCode!, raw, body }); });
		});
		req.on("error", reject); req.end();
	});
	const poll = (jobId: string, who?: string) => call(`/class-pdf/status/${jobId}`, who);
	const ready = (t: { skip: (m?: string) => void }) => { if (!redisUp) { t.skip("Redis not reachable"); return false; } return true; };
	const stateOf = (r: { body: any }) => (r.body.data ?? r.body).status;
	const unavailable = async (jobId: string, who: string) => { const r = await poll(jobId, who); assert.equal(r.status, 404, `${who} ${jobId}: ${r.raw}`); return r; };

	it("route gates answer before any job lookup: 401, 403 without view, 403 for a guardian, 403 when the plan lacks report_cards.pdf", async t => {
		if (!ready(t)) return;
		lookups = 0;
		assert.equal((await poll(id.c1)).status, 401);
		assert.equal((await poll(id.c1, "nobody")).status, 403);
		assert.equal((await poll(id.c1, "guardian")).status, 403);
		planAllows = false;
		try {
			const r = await poll(id.c1, "admin");
			assert.equal(r.status, 403);
			assert.equal((r.body.error?.code ?? r.body.code), "FEATURE_NOT_AVAILABLE");
			assert.equal((await poll(`rcpdf-${"0".repeat(64)}`, "admin")).status, 403, "an absent id is gated the same way, so the plan cannot be probed through lookups");
		} finally { planAllows = true; }
		assert.equal(lookups, 0, "no queue lookup happened for any gated request");
	});

	it("absent, malformed-legacy, another school's and out-of-scope ids all return the same 404 status and byte-identical body", async t => {
		if (!ready(t)) return;
		const absent = await unavailable(`rcpdf-${"0".repeat(64)}`, "admin");
		const legacy = await unavailable("0123456789abcdef", "admin");
		const foreign = await unavailable(id.foreign, "admin");
		const wrongBranch = await unavailable(id.c2, "branch-main");
		const wrongTeacher = await unavailable(id.c1, "teacher2");
		const noBranch = await unavailable(id.c1, "branch-none");
		const strip = (r: { raw: string }) => r.raw.replace(/"(requestId|timestamp|traceId)":"[^"]*"/g, "");
		for (const r of [legacy, foreign, wrongBranch, wrongTeacher, noBranch]) assert.equal(strip(r), strip(absent), "no difference between the unavailable cases");
		assert.ok(!/queued|done|failed|unknown|Annex|JSS|school/i.test(absent.raw.replace(/Class PDF job/g, "")), `the body leaks nothing: ${absent.raw}`);
	});

	it("a job that is in scope returns its state: ALL, the matching BRANCH, and the assigned class teacher", async t => {
		if (!ready(t)) return;
		for (const [who, job] of [["admin", id.c1], ["admin", id.c2], ["branch-main", id.c1], ["branch-annex", id.c2], ["teacher1", id.c1], ["teacher2", id.c2]] as const) {
			const r = await poll(job, who);
			assert.equal(r.status, 200, `${who}: ${r.raw}`);
			assert.equal(stateOf(r), "queued");
		}
	});

	it("scope is re-checked at poll time: a class teacher or branch change after enqueue changes the answer immediately", async t => {
		if (!ready(t)) return;
		assert.equal((await poll(id.c1, "teacher1")).status, 200);
		await S.school.run(async () => { await db().class.update({ where: { id: c.c1 }, data: { classTeacherId: c.t2 } }); });
		try {
			await unavailable(id.c1, "teacher1");
			assert.equal((await poll(id.c1, "teacher2")).status, 200);
		} finally { await S.school.run(async () => { await db().class.update({ where: { id: c.c1 }, data: { classTeacherId: c.t1 } }); }); }

		assert.equal((await poll(id.c2, "branch-annex")).status, 200);
		await S.school.run(async () => { await db().class.update({ where: { id: c.c2 }, data: { branchId: S.branchId } }); });
		try {
			await unavailable(id.c2, "branch-annex");
			assert.equal((await poll(id.c2, "branch-main")).status, 200);
		} finally { await S.school.run(async () => { await db().class.update({ where: { id: c.c2 }, data: { branchId: c.annex } }); }); }
		assert.equal((await poll(id.c2, "branch-annex")).status, 200, "restored");
	});

	it("the class is resolved from trusted job data inside the caller's tenant: a class that no longer exists is unavailable, and so is a job whose tenant is not the caller's", async t => {
		if (!ready(t)) return;
		const { enqueueClassPdf } = await import("../../src/infrastructure/jobs/queues/class-pdf.queue");
		const gone = scope(S, randomUUID()), spoof = scope(S, c.c1, { schoolId: Other.school.schoolId, tenantSchema: Other.school.schemaName, template: "spoof" });
		const goneId = classPdfJobId(gone), spoofId = classPdfJobId(spoof);
		await enqueueClassPdf(goneId, dataOf(gone));
		await enqueueClassPdf(spoofId, dataOf(spoof));
		try {
			const absent = await unavailable(`rcpdf-${"1".repeat(64)}`, "admin");
			assert.equal((await unavailable(goneId, "admin")).raw, absent.raw);
			assert.equal((await unavailable(spoofId, "admin")).raw, absent.raw, "a job of another tenant is invisible even when its class id exists here");
		} finally {
			const { classPdfQueue } = await import("../../src/infrastructure/jobs/queues/class-pdf.queue");
			for (const j of [goneId, spoofId]) await classPdfQueue.remove(j).catch(() => undefined);
		}
	});
});
