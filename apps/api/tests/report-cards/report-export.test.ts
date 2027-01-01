import { describe, it, beforeEach, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createTestSchool, dbTestsEnabled, skipReason, TestSchool, mainBranchId } from "../helpers/test-database";
import { buildZip, readZip } from "../../src/modules/report-cards/services/zip-store";
import { ReportExportsRepository } from "../../src/modules/report-cards/repositories/report-exports.repository";
import { ReportExportService } from "../../src/modules/report-cards/services/report-export.service";
import { loadReportPdfControls } from "../../src/modules/report-cards/services/report-pdf-controls";
import { Access } from "../../src/foundation/access.service";
import { reportPdfMetrics } from "../../src/modules/report-cards/services/report-pdf-metrics";

const NOW = new Date("2026-12-20T10:00:00Z");
const staff = (userId: string, perms: Array<[string, "ALL" | "BRANCH"]>, branches: string[] = []) => new Access("school", userId, "m-" + userId, "STAFF", "st-" + userId, new Set(), false, new Map(perms), new Set(branches));
const family = () => new Access("school", "p1", "m-p1", "GUARDIAN", "g1", new Set(), false, new Map([["report_cards.view", "OWN"]] as any));

describe("R2.4 W5 ZIP writer", () => {
	it("round-trips entries deterministically and refuses unsafe names", () => {
		const e = [{ name: "manifest.json", data: Buffer.from("{}") }, { name: "a.pdf", data: Buffer.from("%PDF-x") }];
		const z = buildZip(e);
		assert.deepEqual(readZip(z).map(x => [x.name, x.data.toString()]), [["manifest.json", "{}"], ["a.pdf", "%PDF-x"]]);
		assert.ok(buildZip(e).equals(z));
		for (const bad of ["../x", "/x", "a\\b", ""]) assert.throws(() => buildZip([{ name: bad, data: Buffer.alloc(1) }]));
		assert.throws(() => buildZip([e[1], e[1]]));
	});
});

describe("R2.4 W5 fair dispatcher on real Redis", () => {
	let redis: any, d: any, prefix: string, ok = false;
	beforeEach(async () => {
		try {
			redis = (await import("../../src/infrastructure/jobs/connection")).redisConnection; await redis.connect().catch(() => undefined); ok = (await redis.ping()) === "PONG";
		} catch { ok = false; }
		if (!ok && process.env.CI) throw new Error("Redis required in CI");
		if (ok) { prefix = `rcxtest:${randomUUID()}:`; d = new (await import("../../src/modules/report-cards/services/export-dispatcher")).ExportDispatcher(redis, prefix); }
	});
	after(async () => { try { redis?.disconnect(); } catch { /* closed */ } });
	afterEach(async () => { if (ok) { const k = await redis.keys(prefix + "*"); if (k.length) await redis.del(...k); } });
	const job = (s: string, i: number) => ({ schoolId: s, tenantSchema: "t_" + s, exportId: "e", itemId: `${s}${i}` });

	it("is FIFO inside a school and round-robin across schools", async (t) => {
		if (!ok) return t.skip("no redis");
		for (let i = 1; i <= 4; i++) await d.enqueue(job("A", i));
		await d.enqueue(job("B", 1)); await d.enqueue(job("C", 1)); await d.enqueue(job("B", 2));
		const out: string[] = [];
		for (let i = 0; i < 7; i++) { const j = await d.next(1000, 60_000, null); out.push(j.itemId); await d.ack(j); }
		assert.deepEqual(out, ["A1", "B1", "C1", "A2", "B2", "A3", "A4"]);
		assert.equal(await d.next(1000, 60_000, null), null);
	});
	it("hands each job to exactly one of many concurrent workers", async (t) => {
		if (!ok) return t.skip("no redis");
		for (let i = 0; i < 30; i++) await d.enqueue(job(i % 3 ? "A" : "B", i));
		const got = (await Promise.all(Array.from({ length: 40 }, () => d.next(1000, 60_000, null)))).filter(Boolean).map((j: any) => j.itemId);
		assert.equal(got.length, 30); assert.equal(new Set(got).size, 30);
	});
	it("per-school in-flight limit holds a busy school back without blocking others; leases expire", async (t) => {
		if (!ok) return t.skip("no redis");
		for (let i = 1; i <= 3; i++) await d.enqueue(job("A", i));
		await d.enqueue(job("B", 1));
		const a1 = await d.next(1000, 5000, 1), b1 = await d.next(1000, 5000, 1);
		assert.deepEqual([a1.itemId, b1.itemId], ["A1", "B1"]);
		assert.equal(await d.next(2000, 5000, 1), null);
		await d.ack(a1);
		assert.equal((await d.next(2000, 5000, 1)).itemId, "A2");
		assert.equal((await d.next(9000, 5000, 1)).itemId, "A3");
	});
	it("a late acknowledgement cannot release the slot of a later hand-out of the same item", async (t) => {
		if (!ok) return t.skip("no redis");
		await d.enqueue(job("A", 1));
		const a = await d.next(1000, 5000, 1);                 // worker A gets item A1
		await d.enqueue(job("A", 1));                          // A's lease lapses and the item is handed out again
		const b = await d.next(7000, 5000, 1);
		assert.deepEqual([a.itemId, b.itemId], ["A1", "A1"]);
		assert.notEqual(a.dispatchToken, b.dispatchToken);
		await d.enqueue(job("A", 2));
		await d.ack(a);                                        // A finishes late
		assert.equal(await redis.zcard(`${prefix}active:A`), 1, "B still holds its slot");
		assert.equal(await d.next(7100, 5000, 1), null, "maxActive is still respected");
		await d.ack(b);
		assert.equal((await d.next(7200, 5000, 1)).itemId, "A2");
	});
});

describe("R2.4 W5 export service (real database, fake store, queue and renderer)", { skip: dbTestsEnabled ? false : skipReason }, () => {
	let school: TestSchool; const schools: TestSchool[] = [];
	const db = (): any => (require("../../src/infrastructure/database/prisma/prisma.client") as any).getTenantClient();
	const queued: any[] = []; const objects = new Map<string, Buffer>(); let failClass: string | null = null, renders = 0, now = NOW, branchId = "";
	// Injected store faults, and a hook that runs while a ZIP is being written.
	const fault = { zipPut: false, getNull: false, onZipPut: null as null | (() => Promise<void>), onPdfPut: null as null | (() => Promise<void>) };
	const classes: Record<string, { id: string; name: string; branchId: string }> = {};
	const run = <T>(fn: () => Promise<T>) => school.run(fn);
	const svc = (env: Record<string, string> = { REPORT_EXPORT_DISPATCH_ENABLED: "true" }, cardsIn: (classId: string) => Promise<number> = async () => 2) => new ReportExportService({
		reportExportsRepository: new ReportExportsRepository(),
		reportCardsRepository: { currentTerm: async () => ({ id: "term1" }), classOf: async (id: string) => classes[id] ?? null, allClasses: async () => Object.values(classes) } as any,
		reportCardRevisionsRepository: {} as any, reportSnapshotsRepository: {} as any,
		reportCardRenderer: { classPdf: async (_s: string, _t: string, classId: string) => { renders++; if (classId === failClass) throw new Error("secret student Ada"); return { buffer: Buffer.from("%PDF " + classId + renders), cached: false }; } } as any,
		exportStore: { put: async (k: string, b: Buffer) => { if (k.endsWith(".zip")) { if (fault.zipPut) throw new Error("storage down"); const hook = fault.onZipPut; fault.onZipPut = null; await hook?.(); } else { const hook = fault.onPdfPut; fault.onPdfPut = null; await hook?.(); } objects.set(k, b); }, get: async (k: string) => fault.getNull ? null : objects.get(k) ?? null, remove: async (ks: string[]) => { ks.forEach(k => objects.delete(k)); }, list: async (f: string) => [...objects.keys()].filter(k => k.startsWith(`${f}/`)).map(k => k.slice(f.length + 1)), signedUrl: async (k: string, f: string, s: number) => `https://signed.test/${k}?e=${s}` },
		exportDispatch: { enqueue: async (j: any) => { queued.push(j); } },
		classItems: (async (_r: any, _t: string, classId: string) => classId === "empty" ? { cls: {} as any, items: [] } : { cls: {} as any, items: Array.from({ length: await cardsIn(classId) }, () => ({}) as any) }) as any,
		controls: loadReportPdfControls(env),
	}, () => now);
	const admin = () => staff("u1", [["report_cards.export", "ALL"]]);
	const drain = async (s: ReportExportService) => { const out: string[] = []; while (queued.length) out.push(await run(() => s.runItem(queued.shift(), 60_000))); return out; };

	beforeEach(async () => {
		school = await createTestSchool(); schools.push(school);
		queued.length = 0; objects.clear(); fault.zipPut = false; fault.getNull = false; fault.onZipPut = null; fault.onPdfPut = null; failClass = null; renders = 0; now = NOW; reportPdfMetrics.reset();
		branchId = await school.run(async () => mainBranchId(db()));
		await school.run(async () => { for (const n of ["c1", "c2", "c3", "empty"]) await db().class.create({ data: { id: n, name: n.toUpperCase(), branchId } }); });
		for (const n of ["c1", "c2", "c3", "empty"]) classes[n] = { id: n, name: n.toUpperCase(), branchId };
		await school.run(async () => { const s = await db().session.create({ data: { name: "S", startDate: new Date("2026-09-01"), endDate: new Date("2027-07-01"), isCurrent: true } }); await db().term.create({ data: { id: "term1", sessionId: s.id, name: "first", startDate: new Date("2026-09-01"), endDate: new Date("2026-12-15"), isCurrent: true } }); });
	});
	afterEach(async () => { for (const s of schools.splice(0)) await s.drop(); });

	it("is off unless dispatch is enabled", async () => {
		await assert.rejects(run(() => svc({}).create({ schoolId: "sch", tenantSchema: "x", access: admin(), classIds: ["c1"] })), /not switched on/);
	});
	it("builds a ZIP of per-class PDFs with a content-free manifest; skipped classes are labelled", async () => {
		const s = svc();
		const v = await run(() => s.create({ schoolId: "sch", tenantSchema: "x", access: admin(), all: true }));
		assert.equal(queued.length, 4);
		assert.deepEqual((await drain(s)).sort(), ["done", "done", "done", "skipped"]);
		const st = await run(() => s.status(v.id, admin()));
		assert.equal(st.state, "ready"); assert.ok(st.expiresAt && st.expiresAt.getTime() === NOW.getTime() + 24 * 3600_000);
		const dl = await run(() => s.download(v.id, admin()));
		assert.ok(dl.expiresInSeconds <= 900 && !dl.partial);
		const zip = readZip([...objects.entries()].find(([k]) => k.endsWith(".zip"))![1]);
		assert.deepEqual(zip.map(e => e.name).filter(n => n.endsWith(".pdf")).length, 3);
		const manifest = JSON.parse(zip.find(e => e.name === "manifest.json")!.data.toString());
		assert.equal(manifest.complete, true);
		assert.ok(!/Ada|mark|remark/i.test(JSON.stringify(manifest)));
	});
	it("an export whose classes all have nothing published is ready WITH a downloadable manifest-only ZIP", async () => {
		const s = svc();
		const v = await run(() => s.create({ schoolId: "sch", tenantSchema: "x", access: admin(), classIds: ["empty"] }));
		assert.deepEqual(await drain(s), ["skipped"]);
		const st = await run(() => s.status(v.id, admin()));
		assert.equal(st.state, "ready"); assert.equal(st.classes[0].state, "skipped");
		const dl = await run(() => s.download(v.id, admin()));
		assert.equal(dl.partial, false);
		const zip = readZip([...objects.entries()].find(([k]) => k.endsWith(".zip"))![1]);
		assert.deepEqual(zip.map(e => e.name), ["manifest.json"]);
		const manifest = JSON.parse(zip[0].data.toString());
		assert.deepEqual(manifest.classes.map((c: any) => [c.classId, c.state, c.file]), [["empty", "skipped", null]]);
		assert.equal(renders, 0);
	});
	it("a class over the class-card cap is not rendered: it fails with a fixed reason, is retryable and is labelled in the manifest", async () => {
		const env = { REPORT_EXPORT_DISPATCH_ENABLED: "true", REPORT_CLASS_MAX_CARDS: "2" };
		const s = svc(env, async (classId: string) => classId === "c2" ? 3 : 2);
		const v = await run(() => s.create({ schoolId: "sch", tenantSchema: "x", access: admin(), classIds: ["c1", "c2"] }));
		assert.deepEqual((await drain(s)).sort(), ["done", "failed"]);
		assert.equal(renders, 1);
		const st = await run(() => s.status(v.id, admin()));
		assert.equal(st.state, "partial");
		assert.deepEqual(st.classes.map(c => [c.classId, c.state, c.reason]), [["c1", "ready", null], ["c2", "failed", "class_too_large"]]);
		const manifest = JSON.parse(readZip([...objects.entries()].find(([k]) => k.endsWith(".zip"))![1]).find(e => e.name === "manifest.json")!.data.toString());
		assert.equal(manifest.complete, false);
		assert.equal(manifest.classes.find((c: any) => c.classId === "c2").reason, "class_too_large");
		const raised = svc({ ...env, REPORT_CLASS_MAX_CARDS: "3" }, async () => 3);
		await run(() => raised.retry(v.id, admin(), "x", "sch"));
		await drain(raised);
		assert.equal((await run(() => raised.status(v.id, admin()))).state, "ready");
	});
	it("when every class is over the cap the export is failed and offers no download", async () => {
		const s = svc({ REPORT_EXPORT_DISPATCH_ENABLED: "true", REPORT_CLASS_MAX_CARDS: "1" });
		const v = await run(() => s.create({ schoolId: "sch", tenantSchema: "x", access: admin(), classIds: ["c1"] }));
		await drain(s);
		assert.equal((await run(() => s.status(v.id, admin()))).state, "failed");
		await assert.rejects(run(() => s.download(v.id, admin())), /not available/);
		assert.equal(renders, 0);
	});
	it("a failed class gives a labelled partial export; retry re-renders only the failed class", async () => {
		const s = svc(); failClass = "c2";
		const v = await run(() => s.create({ schoolId: "sch", tenantSchema: "x", access: admin(), classIds: ["c1", "c2", "c3"] }));
		await drain(s);
		let st = await run(() => s.status(v.id, admin()));
		assert.equal(st.state, "partial"); assert.equal(st.classes.find(c => c.classId === "c2")!.state, "failed");
		assert.ok((await run(() => s.download(v.id, admin()))).partial);
		const err = await run(() => db().$queryRawUnsafe(`SELECT "lastError" FROM "ReportExportItem" WHERE "state"='failed'`));
		assert.equal(err[0].lastError, "render_failed");
		failClass = null; const before = renders;
		await run(() => s.retry(v.id, admin(), "x", "sch"));
		assert.equal(queued.length, 1);
		await drain(s);
		assert.equal(renders - before, 1);
		st = await run(() => s.status(v.id, admin()));
		assert.equal(st.state, "ready");
		const manifest = JSON.parse(readZip([...objects.entries()].find(([k]) => k.endsWith(".zip"))![1]).find(e => e.name === "manifest.json")!.data.toString());
		assert.equal(manifest.complete, true);
	});
	it("two finishers settle once; duplicate or lost deliveries do nothing", async () => {
		const s = svc();
		await run(() => s.create({ schoolId: "sch", tenantSchema: "x", access: admin(), classIds: ["c1"] }));
		const j = queued.shift();
		assert.equal(await run(() => s.runItem(j, 60_000)), "done");
		assert.equal(await run(() => s.runItem(j, 60_000)), "lost");
		await Promise.all([run(() => s.finalise(j.exportId, "sch")), run(() => s.finalise(j.exportId, "sch"))]);
		assert.equal(renders, 1);
	});
	it("authorisation is checked at create, poll, retry and download", async () => {
		const s = svc();
		const other = Object.assign(branchId, {}) && "other-branch";
		await assert.rejects(run(() => s.create({ schoolId: "sch", tenantSchema: "x", access: family(), classIds: ["c1"] })), /permission/);
		await assert.rejects(run(() => s.create({ schoolId: "sch", tenantSchema: "x", access: staff("u2", [["report_cards.view", "ALL"]]), classIds: ["c1"] })), /permission/);
		await assert.rejects(run(() => s.create({ schoolId: "sch", tenantSchema: "x", access: staff("u2", [["report_cards.export", "BRANCH"]], [other]), classIds: ["c1"] })), /not found/i);
		await assert.rejects(run(() => s.create({ schoolId: "sch", tenantSchema: "x", access: staff("u2", [["report_cards.export", "BRANCH"]], [branchId]), all: true })), /school-wide/);
		await assert.rejects(run(() => s.create({ schoolId: "sch", tenantSchema: "x", access: admin(), classIds: ["nope"] })), /not found/i);
		const v = await run(() => s.create({ schoolId: "sch", tenantSchema: "x", access: staff("u2", [["report_cards.export", "BRANCH"]], [branchId]), classIds: ["c1"] }));
		await drain(s);
		const same = staff("u2", [["report_cards.export", "BRANCH"]], [branchId]);
		await run(() => s.status(v.id, same)); await run(() => s.download(v.id, same));
		for (const bad of [admin(), staff("u2", [["report_cards.view", "ALL"]]), staff("u2", [["report_cards.export", "BRANCH"]], [other]), family()]) {
			await assert.rejects(run(() => s.status(v.id, bad)), /not found/i);
			await assert.rejects(run(() => s.download(v.id, bad)), /not found/i);
			await assert.rejects(run(() => s.retry(v.id, bad, "x", "sch")), /not found/i);
		}
	});
	it("class-count and queued caps refuse before anything is created", async () => {
		const env = { REPORT_EXPORT_DISPATCH_ENABLED: "true", REPORT_EXPORT_MAX_CLASSES: "2", REPORT_EXPORT_MAX_QUEUED_PER_SCHOOL: "1" };
		const s = svc(env);
		await assert.rejects(run(() => s.create({ schoolId: "sch", tenantSchema: "x", access: admin(), all: true })), /too many classes/);
		await run(() => s.create({ schoolId: "sch", tenantSchema: "x", access: admin(), classIds: ["c1"] }));
		await assert.rejects(run(() => s.create({ schoolId: "sch", tenantSchema: "x", access: admin(), classIds: ["c2"] })), /already being prepared/);
		assert.equal(Number((await run(() => db().$queryRawUnsafe(`SELECT COUNT(*) n FROM "ReportExport"`)))[0].n), 1);
	});
	it("concurrent creates cannot exceed the queued cap", async () => {
		const s = svc({ REPORT_EXPORT_DISPATCH_ENABLED: "true", REPORT_EXPORT_MAX_QUEUED_PER_SCHOOL: "2" });
		const out = await Promise.allSettled(Array.from({ length: 5 }, () => run(() => s.create({ schoolId: "sch", tenantSchema: "x", access: admin(), classIds: ["c1"] }))));
		assert.equal(out.filter(o => o.status === "fulfilled").length, 2);
		for (const o of out) if (o.status === "rejected") assert.equal((o.reason as any).code, "REPORT_EXPORT_BUSY");
		assert.equal(Number((await run(() => db().$queryRawUnsafe(`SELECT COUNT(*) n FROM "ReportExport"`)))[0].n), 2);
		assert.equal(queued.length, 2);
	});
	it("retrying takes a queued slot, so concurrent retries and creates cannot exceed the cap", async () => {
		const s = svc({ REPORT_EXPORT_DISPATCH_ENABLED: "true", REPORT_EXPORT_MAX_QUEUED_PER_SCHOOL: "1" });
		failClass = "c1";
		const first = await run(() => s.create({ schoolId: "sch", tenantSchema: "x", access: admin(), classIds: ["c1"] })); await drain(s);
		const second = await run(() => s.create({ schoolId: "sch", tenantSchema: "x", access: admin(), classIds: ["c1"] })); await drain(s);
		const out = await Promise.allSettled([
			run(() => s.retry(first.id, admin(), "x", "sch")),
			run(() => s.retry(second.id, admin(), "x", "sch")),
			run(() => s.create({ schoolId: "sch", tenantSchema: "x", access: admin(), classIds: ["c2"] })),
		]);
		assert.equal(out.filter(o => o.status === "fulfilled").length, 1);
		assert.equal(Number((await run(() => db().$queryRawUnsafe(`SELECT COUNT(*) n FROM "ReportExport" WHERE "state" IN ('queued','running')`)))[0].n), 1);
	});
	it("artifacts are deleted 24 hours after the terminal state; metadata stays and download stops", async () => {
		const s = svc();
		const v = await run(() => s.create({ schoolId: "sch", tenantSchema: "x", access: admin(), classIds: ["c1", "c3"] }));
		await drain(s);
		now = new Date(NOW.getTime() + 24 * 3600_000 - 1000);
		assert.deepEqual(await run(() => s.sweep("sch", "x", 60_000, 10)), { finalised: 0, expired: 0, requeued: 0 });
		assert.ok(objects.size > 0);
		now = new Date(NOW.getTime() + 24 * 3600_000 + 1000);
		assert.equal((await run(() => s.sweep("sch", "x", 60_000, 10))).expired, 1);
		assert.equal(objects.size, 0);
		assert.equal((await run(() => s.status(v.id, admin()))).state, "expired");
		await assert.rejects(run(() => s.download(v.id, admin())), /not available/);
	});
	const zips = () => [...objects.keys()].filter(k => k.endsWith(".zip"));
	const stateOf = async (s: ReportExportService, id: string) => (await run(() => s.status(id, admin()))).state;
	const sweep = (s: ReportExportService) => run(() => s.sweep("sch", "x", 60_000, 10));
	/** Renders both classes; the export is left unfinalised because the ZIP cannot be written. */
	const stranded = async () => {
		const s = svc();
		const v = await run(() => s.create({ schoolId: "sch", tenantSchema: "x", access: admin(), classIds: ["c1", "c3"] }));
		fault.zipPut = true;
		await run(() => s.runItem(queued.shift(), 60_000));
		await assert.rejects(run(() => s.runItem(queued.shift(), 60_000)), /storage down/);
		return { s, id: v.id };
	};

	it("a ZIP storage failure leaves the export live; a later sweep, after a restart, finalises it without rendering again", async () => {
		const { s, id } = await stranded();
		assert.equal(await stateOf(s, id), "running");
		assert.deepEqual(await sweep(s), { finalised: 0, expired: 0, requeued: 0 }, "a still-failing store neither settles nor breaks the sweep");
		assert.equal(await stateOf(s, id), "running");
		fault.zipPut = false;
		const restarted = svc();
		assert.equal((await sweep(restarted)).finalised, 1);
		assert.equal(await stateOf(restarted, id), "ready");
		assert.equal(renders, 2);
		assert.equal(readZip(objects.get(zips()[0])!).length, 3);
		await run(() => restarted.download(id, admin()));
		assert.equal((await sweep(restarted)).finalised, 0);
	});
	it("a failed settlement write is recovered by the sweep and leaves one ZIP", async () => {
		const s = svc();
		const v = await run(() => s.create({ schoolId: "sch", tenantSchema: "x", access: admin(), classIds: ["c1"] }));
		const repo = ReportExportsRepository.prototype, settle = repo.settle;
		repo.settle = async () => { throw new Error("connection lost"); };
		try { await assert.rejects(run(() => s.runItem(queued.shift(), 60_000)), /connection lost/); }
		finally { repo.settle = settle; }
		assert.equal(await stateOf(s, v.id), "running");
		assert.equal((await sweep(s)).finalised, 1);
		assert.equal(await stateOf(s, v.id), "ready");
		assert.equal(zips().length, 1);
	});
	it("concurrent finalisers settle once and the settled ZIP stays intact", async () => {
		const { s, id } = await stranded();
		fault.zipPut = false;
		const out = await Promise.all([1, 2, 3].map(() => run(() => svc().finalise(id, "sch"))));
		assert.equal(out.filter(Boolean).length, 1);
		assert.equal(zips().length, 1);
		await run(() => s.download(id, admin()));
	});
	it("a finaliser overtaken by a retry cannot settle or overwrite the newer result", async () => {
		const s = svc(); failClass = "c3";
		const v = await run(() => s.create({ schoolId: "sch", tenantSchema: "x", access: admin(), classIds: ["c1", "c3"] }));
		fault.zipPut = true;
		await run(() => s.runItem(queued.shift(), 60_000));
		await assert.rejects(run(() => s.runItem(queued.shift(), 60_000)));
		fault.zipPut = false;
		// While the slow finaliser writes its partial ZIP, another one settles it, the failed class is retried and the export completes.
		fault.onZipPut = async () => {
			await svc().finalise(v.id, "sch");
			failClass = null;
			await svc().retry(v.id, admin(), "x", "sch");
			await drain(svc());
		};
		assert.equal(await run(() => s.finalise(v.id, "sch")), false);
		assert.equal(await stateOf(s, v.id), "ready");
		assert.equal(zips().length, 1, "the superseded and the stale ZIP are gone");
		await run(() => s.download(v.id, admin()));
		assert.equal(readZip(objects.get(zips()[0])!).length, 3);
	});
	it("an unreadable class PDF that still exists is waited for, not rendered again", async () => {
		const { s, id } = await stranded();
		fault.zipPut = false; fault.getNull = true;
		assert.equal((await sweep(s)).finalised, 0);
		assert.equal(await stateOf(s, id), "running");
		fault.getNull = false;
		assert.equal((await sweep(s)).finalised, 1);
		assert.equal(renders, 2);
	});
	it("a class PDF that is really gone is rendered again, or fails once its attempts are used up", async () => {
		for (const [env, expected] of [[{}, "ready"], [{ REPORT_EXPORT_MAX_ITEM_ATTEMPTS: "1" }, "partial"]] as const) {
			const { id } = await stranded();
			fault.zipPut = false;
			objects.delete([...objects.keys()].find(k => k.includes(id) && k.endsWith(".pdf"))!);
			const s = svc({ REPORT_EXPORT_DISPATCH_ENABLED: "true", ...env });
			await sweep(s);
			now = new Date(now.getTime() + 120_000);
			await sweep(s);
			await drain(s);
			assert.equal(await stateOf(s, id), expected);
		}
	});
	it("expiry removes every file of the export, including a ZIP left by an earlier attempt", async () => {
		const s = svc();
		const v = await run(() => s.create({ schoolId: "sch", tenantSchema: "x", access: admin(), classIds: ["c1"] }));
		await drain(s);
		objects.set(`schools/sch/report-cards/exports/${v.id}/export-leftover.zip`, Buffer.from("x"));
		now = new Date(NOW.getTime() + 24 * 3600_000 + 1000);
		assert.equal((await sweep(s)).expired, 1);
		assert.equal(objects.size, 0);
	});
	/** Worker A claims, its lease lapses while it is still working, worker B reclaims and completes. A's own PDF write then lands last. */
	const overtaken = async (late: "succeeds" | "fails") => {
		const s = svc();
		const v = await run(() => s.create({ schoolId: "sch", tenantSchema: "x", access: admin(), classIds: ["c1"] }));
		const job = queued.shift();
		let winner: { key: string; sha256: string } | null = null;
		fault.onPdfPut = async () => {
			now = new Date(now.getTime() + 120_000);
			assert.equal(await svc().runItem(job, 60_000), "done", "worker B");
			const [row] = await new ReportExportsRepository().itemsOf(v.id);
			winner = { key: row.objectKey!, sha256: row.sha256! };
			if (late === "fails") throw new Error("worker A dies");
		};
		assert.equal(await run(() => s.runItem(job, 60_000)), "lost", "worker A");
		return { s, id: v.id, winner: winner! as { key: string; sha256: string } };
	};
	for (const late of ["succeeds", "fails"] as const) {
		it(`a worker whose lease lapsed and then ${late} cannot overwrite or undo the winning attempt`, async () => {
			const { s, id, winner } = await overtaken(late);
			const [row] = await run(() => new ReportExportsRepository().itemsOf(id));
			assert.deepEqual([row.state, row.attempts, row.objectKey, row.sha256], ["ready", 2, winner.key, winner.sha256]);
			assert.equal(createHash("sha256").update(objects.get(winner.key)!).digest("hex"), winner.sha256);
			assert.deepEqual([...objects.keys()].filter(k => k.endsWith(".pdf")), [winner.key], "the stale PDF is removed");
			assert.equal(await stateOf(s, id), "ready");
			assert.equal(zips().length, 1);
			await run(() => s.download(id, admin()));
		});
	}
	it("a stale completion is refused while the newer claim is still rendering", async () => {
		const s = svc(), repo = new ReportExportsRepository();
		const v = await run(() => s.create({ schoolId: "sch", tenantSchema: "x", access: admin(), classIds: ["c1"] }));
		const { itemId } = queued.shift();
		const a = await run(() => repo.claimItem(itemId, NOW, 1000));
		const b = await run(() => repo.claimItem(itemId, new Date(NOW.getTime() + 5000), 1000));
		assert.equal(await run(() => repo.finishItem(itemId, a!.attempts, NOW, { state: "skipped" })), false);
		assert.equal(await run(() => repo.finishItem(itemId, a!.attempts, NOW, { state: "failed", lastError: "render_failed" })), false);
		assert.equal((await run(() => repo.itemsOf(v.id)))[0].state, "running");
		assert.equal(await run(() => repo.finishItem(itemId, b!.attempts, NOW, { state: "skipped" })), true);
	});
	it("a lapsed running item is handed out again by the sweep", async () => {
		const s = svc();
		await run(() => s.create({ schoolId: "sch", tenantSchema: "x", access: admin(), classIds: ["c1"] }));
		const j = queued.shift();
		await run(() => new ReportExportsRepository().claimItem(j.itemId, NOW, 1000));
		now = new Date(NOW.getTime() + 5000);
		assert.equal((await run(() => s.sweep("sch", "x", 60_000, 10))).requeued, 1);
		assert.equal(await run(() => s.runItem(queued.shift(), 60_000)), "done");
	});
});
