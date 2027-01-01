/*
| R2.4 W3: the issued individual PDF on a REAL school database (real repositories, real transactions, real triggers).
| Only the mark-sheet world (students' scores, which sheets are published) is simulated; cards, revisions, actions, releases,
| pointers and the audit outbox are the real tables. Runs only against a database whose name contains "test".
*/
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createTestSchool, dbTestsEnabled, mainBranchId, skipReason, TestSchool } from "../helpers/test-database";
import { access, admin, approveCards, auditLog, BANDS, fakeRepo, pub, worldWith } from "./helpers";
import { ReportCardsRepository } from "../../src/modules/report-cards/repositories/report-cards.repository";
import { ReportCardRevisionsRepository } from "../../src/modules/report-cards/repositories/report-card-revisions.repository";
import { ReportCardBuilder } from "../../src/modules/report-cards/services/report-card-builder.service";
import { ReportCardLifecycleService } from "../../src/modules/report-cards/services/report-card-lifecycle.service";
import { ReportCardReleaseService } from "../../src/modules/report-cards/services/report-card-release.service";
import { GenerateReportCardsUseCase } from "../../src/modules/report-cards/usecases/generate-report-cards.usecase";
import { AmendReportCardUseCase, PublishReportCardsUseCase, UnpublishReportCardsUseCase } from "../../src/modules/report-cards/usecases/publish-report-cards.usecases";
import { UpdateRemarksUseCase } from "../../src/modules/report-cards/usecases/update-remarks.usecase";
import { GetReportCardUseCase, ListReportCardsUseCase, ReportCardHistoryUseCase } from "../../src/modules/report-cards/usecases/report-cards-read.usecases";
import { AuditService } from "../../src/modules/audit/services/audit.service";
import { AuditOutboxRepositoryImpl } from "../../src/modules/audit/repositories/audit-outbox.repository.impl";

const NOW = new Date("2026-10-05T09:00:00Z");
const LATER = new Date("2026-10-20T09:00:00Z");
const guardian = (me: string) => access({ persona: "GUARDIAN", me, can: ["report_cards.view"], scopes: { "report_cards.view": "OWN" } });
const family = () => guardian("g1");
const publisher = () => access({ can: ["report_cards.view", "report_cards.publish"] });
const noNotify: any = { notifyPublished: async () => ({ told: [], created: 0, duplicates: 0 }) };

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { templateDataFor } from "../../src/modules/report-cards/services/report-card-renderer.service";
import { releasedContent } from "../../src/modules/report-cards/services/released-report.view";
import { classTeacher } from "./helpers";

import { ReleaseSnapshotService } from "../../src/modules/report-cards/services/release-snapshot.service";
import { ReportSnapshotsRepository } from "../../src/modules/report-cards/repositories/report-snapshots.repository";
import { TemplateAssignmentsRepository } from "../../src/modules/report-cards/repositories/template-assignments.repository";
import { ReportsClassPlaces } from "../../src/modules/report-cards/services/class-places";
import { createHash } from "node:crypto";
import { ReportDocumentsRepository } from "../../src/modules/report-cards/repositories/report-documents.repository";
import { ReportDocumentService, documentJobId } from "../../src/modules/report-cards/services/report-document.service";
import { RequestReportDocumentUseCase, ReportDocumentStatusUseCase, DownloadReportDocumentUseCase } from "../../src/modules/report-cards/usecases/report-document.usecases";
import { reportPdfMetrics } from "../../src/modules/report-cards/services/report-pdf-metrics";
import { loadReportPdfControls } from "../../src/modules/report-cards/services/report-pdf-controls";
import { ReportCardController } from "../../src/modules/report-cards/controllers/report-card.controller";
describe("R2.4 W3 individual document (real database, fake queue, store and renderer)", { skip: dbTestsEnabled ? false : skipReason }, () => {
	let school: TestSchool;
	const schools: TestSchool[] = [];
	const db = (): any => (require("../../src/infrastructure/database/prisma/prisma.client") as any).getTenantClient();
	let world: ReturnType<typeof worldWith>;
	let t: ReturnType<typeof wire>;

	const seedSchool = (s: TestSchool) => s.run(async () => {
		const session = await db().session.create({ data: { name: "2026/2027", startDate: new Date("2026-09-01"), endDate: new Date("2027-07-01"), isCurrent: true } });
		await db().term.create({ data: { id: "term1", sessionId: session.id, name: "first", startDate: new Date("2026-09-01"), endDate: new Date("2026-12-15"), isCurrent: true } });
		const branchId = await mainBranchId(db());
		await db().class.create({ data: { id: "c1", name: "JSS 1", branchId } });
		for (const id of ["a", "b", "c"]) await db().student.create({ data: { id, firstName: id.toUpperCase(), lastName: "Pupil", branchId } });
		for (const [g, st] of [["g1", "a"], ["g2", "b"]]) {
			await db().guardian.create({ data: { id: g, firstName: "Mrs", lastName: g, email: `${g}@x.test` } });
			await db().studentGuardian.create({ data: { studentId: st, guardianId: g, relation: "mother" } });
		}
		return branchId as string;
	});

	function wire() {
		const fr = fakeRepo(world);
		const keep = ["classOf", "term", "currentTerm", "studentsOnList", "subjectsWithSheets", "gradesForSheets", "attendanceByStudent", "guardiansOf"] as const;
		const repo: any = Object.assign(new ReportCardsRepository(), Object.fromEntries(keep.map(m => [m, (fr.repo as any)[m]])));
		const builder = new ReportCardBuilder({ reportCardsRepository: repo, gradesSheetsRepository: { bandsFor: async () => BANDS } as any });
		const revs = new ReportCardRevisionsRepository();
		const svc = auditLog().svc;
		const lifecycle = new ReportCardLifecycleService({ reportCardRevisionsRepository: revs, reportCardsRepository: repo, auditService: svc });
		const settings: any = { motto: "Old motto", primaryColor: "#111111", reportCardTemplate: "modern" };
		const snapshots = new ReportSnapshotsRepository(), assignments = new TemplateAssignmentsRepository();
		const snapService = new ReleaseSnapshotService({ schoolRepository: { findById: async () => ({ name: "Sch", logoUrl: null }) } as any, schoolSettingsRepository: { find: async () => settings } as any, reportSnapshotsRepository: snapshots, templateAssignmentsRepository: assignments, reportsClassPlaces: new ReportsClassPlaces(), entitlementsService: { checkFeature: async () => ({ allowed: false }) } });
		const release = new ReportCardReleaseService({ reportCardsRepository: repo, reportCardRevisionsRepository: revs, reportCardBuilder: builder, reportCardLifecycleService: lifecycle, releaseSnapshotService: snapService });
		const deps = { reportCardsRepository: repo, reportCardReleaseService: release, reportCardLifecycleService: lifecycle, reportCardNotifier: noNotify, auditService: svc };
		const read = { reportCardsRepository: repo, reportCardBuilder: builder, reportCardRevisionsRepository: revs };
		return {
			repo, revs, lifecycle, settings, snapshots, assignments, snapService,
			generate: new GenerateReportCardsUseCase({ reportCardsRepository: repo, reportCardBuilder: builder, reportCardLifecycleService: lifecycle, auditService: svc }),
			publish: new PublishReportCardsUseCase(deps as any), unpublish: new UnpublishReportCardsUseCase(deps as any), amend: new AmendReportCardUseCase(deps as any),
			remarks: new UpdateRemarksUseCase({ reportCardsRepository: repo, reportCardLifecycleService: lifecycle, auditService: svc }),
			get: new GetReportCardUseCase(read), list: new ListReportCardsUseCase(read), history: new ReportCardHistoryUseCase(read),
		};
	}

	beforeEach(async () => {
		school = await createTestSchool(); schools.push(school);
		await seedSchool(school);
		world = worldWith([{ id: "m", name: "Maths", sheet: pub("sm") }], { sm: { a: [30, 50], b: [20, 40], c: [10, 20] } });
		t = wire();
	});
	afterEach(async () => { for (const s of schools.splice(0)) await s.drop(); });

	const run = <T>(fn: () => Promise<T>) => school.run(fn);
	const gen = (ids?: string[], when = NOW) => run(() => t.generate.execute({ classId: "c1", ...(ids ? { studentIds: ids } : {}) }, "sch", admin(), { userId: "teacher-1" }, when));
	/** Release needs approved revisions: the open drafts among `ids` go through submit, claim and approve first (the real lifecycle). */
	const publishIds = (ids: string[] | undefined, userId: string, when: Date) => run(async () => {
		const all = ids ?? (await db().reportCard.findMany({ select: { id: true } })).map((c: any) => c.id);
		const drafts = (await db().reportCardRevision.findMany({ where: { reportCardId: { in: all }, status: "draft" }, select: { reportCardId: true } })).map((r: any) => r.reportCardId);
		await approveCards(t.lifecycle, drafts, { now: when });
		return t.publish.execute({ ids: all }, "sch", admin(), { userId }, when);
	});
	const publishAll = (when = NOW) => publishIds(undefined, "publisher-1", when);
	const card = (studentId: string) => run(() => db().reportCard.findUnique({ where: { studentId_termId: { studentId, termId: "term1" } } }));
	const revisions = (cardId: string) => run(() => db().reportCardRevision.findMany({ where: { reportCardId: cardId }, orderBy: { revisionNumber: "asc" } }));
	const listFor = (acc: any) => run(() => t.list.execute({ termId: "term1", page: 1, limit: 50 } as any, acc));
	const keys = (o: object) => Object.keys(o).sort();
	const FORBIDDEN = /amendmentReason|withdrawReason|unpublishReason|releasedById|createdById|submittedBy|approvedBy|withdrawnBy|contentHash|origin|basedOn|openRevision|releasedRevision|actorId|auditOutbox|reportRelease|sourceFingerprint/;




	const jobs: Array<{ id: string; job: any }> = [];
	const objects = new Map<string, Buffer>();
	let renderFails = 0, renders = 0;
	const svc = (env: Record<string, string> = {}, now: () => Date = () => NOW, render?: (...a: unknown[]) => Promise<Buffer>) => new ReportDocumentService({
		reportDocumentsRepository: new ReportDocumentsRepository(), reportCardRevisionsRepository: t.revs, reportSnapshotsRepository: t.snapshots,
		documentQueue: { enqueue: async (id: string, job: any) => { jobs.push({ id, job }); } },
		documentStore: { put: async (k: string, b: Buffer) => { objects.set(k, b); }, get: async (k: string) => objects.get(k) ?? null, remove: async (k: string) => { objects.delete(k); } },
		documentRender: { render: render ?? (async () => { renders++; if (renderFails > 0) { renderFails--; throw new Error("chromium crashed"); } return Buffer.from("%PDF-1.7 fake " + renders); }) },
		liveContext: { context: async () => ({ templateKey: "classic", ctx: { school: { name: "S", logoUrl: null, motto: null, address: null }, branding: { primaryColor: "#000", secondaryColor: null, stampUrl: null, signatureUrl: null } } }) },
		controls: loadReportPdfControls(env),
	}, now);
	const docs = new ReportDocumentsRepository();
	const revOf = async (studentId: string) => { const c = await card(studentId); return (await revisions(c.id))[0]; };
	const reqOf = (s: ReportDocumentService, rev: any) => run(() => s.request({ revision: rev, schoolId: "sch", tenantSchema: "x", userId: "u1" }));
	beforeEach(() => { jobs.length = 0; objects.clear(); renderFails = 0; renders = 0; reportPdfMetrics.reset(); });

	it("release creates no document; the first request creates one and one job; repeats share both", async () => {
		await gen(); await publishAll();
		assert.equal(Number((await run(() => db().$queryRawUnsafe(`SELECT COUNT(*) n FROM "ReportDocument"`)))[0].n), 0);
		const s = svc(), rev = await revOf("a");
		assert.deepEqual(await reqOf(s, rev), { state: "pending", created: true });
		assert.deepEqual(await reqOf(s, rev), { state: "pending", created: false });
		assert.equal(Number((await run(() => db().$queryRawUnsafe(`SELECT COUNT(*) n FROM "ReportDocument"`)))[0].n), 1);
		assert.equal(new Set(jobs.map(j => j.id)).size, 1);
		assert.match(jobs[0].id, /^rcdoc-[0-9a-f]{64}$/);
		assert.equal(jobs[0].id, documentJobId("sch", jobs[0].job.documentId));
	});

	it("the worker renders from the frozen look, verifies the stored object, marks ready, and a ready document is served and never regenerated", async () => {
		await gen(); await publishAll();
		const s = svc(), rev = await revOf("a");
		await reqOf(s, rev);
		const { documentId } = jobs[0].job;
		assert.equal(await run(() => s.run("sch", documentId)), "ready");
		const row = await run(() => docs.byId(documentId));
		assert.equal(row!.state, "ready");
		const got = await run(() => s.bytes(rev.id));
		assert.equal(got!.row.sha256, createHash("sha256").update(got!.bytes).digest("hex"));
		assert.deepEqual(await reqOf(s, rev), { state: "ready", created: false });
		assert.equal(jobs.length, 1);
		assert.equal(await run(() => s.run("sch", documentId)), "ready");
		assert.equal(renders, 1);
		assert.equal((await run(() => s.stateOf(rev.id))).state, "ready");
	});

	it("a ready document is write-once and undeletable in the database; an amendment gets its own document and the old one stays", async () => {
		await gen(); await publishAll();
		const s = svc(), rev = await revOf("a");
		await reqOf(s, rev); await run(() => s.run("sch", jobs[0].job.documentId));
		await assert.rejects(run(() => db().$executeRawUnsafe(`UPDATE "ReportDocument" SET "sha256" = 'x' WHERE "revisionId" = $1`, rev.id)), /write-once/);
		await assert.rejects(run(() => db().$executeRawUnsafe(`UPDATE "ReportDocument" SET "state" = 'pending' WHERE "revisionId" = $1`, rev.id)), /write-once/);
		await assert.rejects(run(() => db().$executeRawUnsafe(`DELETE FROM "ReportDocument" WHERE "revisionId" = $1`, rev.id)), /never deleted/);
		const a = await card("a");
		await run(() => t.amend.execute(a.id, "Typo", admin(), { userId: "x" }, LATER)); await publishIds([a.id], "p", LATER);
		const [, rev2] = await revisions(a.id);
		assert.equal((await run(() => s.stateOf(rev2.id))).state, "not_requested");
		assert.equal((await run(() => s.stateOf(rev.id))).state, "ready");
		assert.ok(await run(() => s.bytes(rev.id)));
	});

	it("a corrupted or missing object is never served", async () => {
		await gen(); await publishAll();
		const s = svc(), rev = await revOf("a");
		await reqOf(s, rev); await run(() => s.run("sch", jobs[0].job.documentId));
		const key = [...objects.keys()][0];
		objects.set(key, Buffer.from("tampered"));
		assert.equal(await run(() => s.bytes(rev.id)), null);
		objects.delete(key);
		assert.equal(await run(() => s.bytes(rev.id)), null);
	});

	it("only one worker can claim a document; a lapsed lease can be claimed again", async () => {
		await gen(); await publishAll();
		const s = svc(), rev = await revOf("a");
		await reqOf(s, rev); const id = jobs[0].job.documentId;
		const [x, y] = await Promise.all([run(() => docs.claim(id, 60_000, NOW)), run(() => docs.claim(id, 60_000, NOW))]);
		assert.equal([x, y].filter(Boolean).length, 1);
		assert.equal(await run(() => docs.claim(id, 60_000, new Date(NOW.getTime() + 1000))), null);
		assert.ok(await run(() => docs.claim(id, 60_000, new Date(NOW.getTime() + 120_000))));
	});

	it("render failures retry within the attempt bound, then the document is failed; a new request re-queues it only while attempts remain", async () => {
		await gen(); await publishAll();
		const s = svc({ REPORT_DOCUMENT_MAX_ATTEMPTS: "2" }), rev = await revOf("a");
		await reqOf(s, rev); const id = jobs[0].job.documentId;
		renderFails = 5;
		await assert.rejects(run(() => s.run("sch", id)), /chromium crashed/);
		assert.equal((await run(() => docs.byId(id)))!.state, "pending");
		assert.equal(await run(() => s.run("sch", id)), "skipped");
		const failed = (await run(() => docs.byId(id)))!;
		assert.deepEqual([failed.state, failed.attempts, failed.lastError], ["failed", 2, "chromium crashed"]);
		assert.deepEqual(await reqOf(s, rev), { state: "failed", created: false });
		const s3 = svc({ REPORT_DOCUMENT_MAX_ATTEMPTS: "3" }); renderFails = 0;
		assert.deepEqual(await reqOf(s3, rev), { state: "pending", created: false });
		assert.equal(await run(() => s3.run("sch", id)), "ready");
	});

	it("the sweep re-queues pending documents nobody is working on, and only those", async () => {
		await gen(); await publishAll();
		const s = svc(), rev = await revOf("a"), revB = await revOf("b");
		await reqOf(s, rev); await reqOf(s, revB); jobs.length = 0;
		const idB = (await run(() => docs.byRevision(revB.id)))!.id;
		const soon = new Date(Date.now() + 3_600_000);
		await run(() => docs.claim(idB, 6_000_000, soon));
		const later = svc({}, () => soon);
		assert.equal(await run(() => later.sweep("sch", "x", 1000, 10)), 1);
		assert.equal(jobs.length, 1);
		assert.notEqual(jobs[0].job.documentId, idB);
	});

	it("admission: the queued cap and the request rate refuse new documents with 429 and create nothing", async () => {
		await gen(); await publishAll();
		const capped = svc({ REPORT_DOCUMENT_MAX_QUEUED_PER_SCHOOL: "1" });
		await reqOf(capped, await revOf("a"));
		await assert.rejects(reqOf(capped, await revOf("b")), (e: any) => e.statusCode === 429 && e.code === "REPORT_PDF_BUSY");
		assert.equal(Number((await run(() => db().$queryRawUnsafe(`SELECT COUNT(*) n FROM "ReportDocument"`)))[0].n), 1);
		assert.deepEqual(await reqOf(capped, await revOf("a")), { state: "pending", created: false });
		const rate = svc({ REPORT_DOCUMENT_REQUESTS_PER_WINDOW: "1", REPORT_DOCUMENT_WINDOW_SECONDS: "3600" });
		await assert.rejects(reqOf(rate, await revOf("c")), (e: any) => e.statusCode === 429);
		assert.equal(reportPdfMetrics.snapshot()["report_pdf_requests{kind=document,outcome=rejected,reason=queued_cap}"], 1);
		assert.ok(!JSON.stringify(reportPdfMetrics.snapshot()).match(/sch|u1|Pupil/));
	});

	const countRows = async () => Number((await run(() => db().$queryRawUnsafe(`SELECT COUNT(*) n FROM "ReportDocument"`)))[0].n);
	const revsOfAll = () => Promise.all(["a", "b", "c"].map(revOf));

	for (const [label, env] of [
		["queued cap", { REPORT_DOCUMENT_MAX_QUEUED_PER_SCHOOL: "1" }],
		["request rate", { REPORT_DOCUMENT_REQUESTS_PER_WINDOW: "1", REPORT_DOCUMENT_WINDOW_SECONDS: "3600" }],
	] as Array<[string, Record<string, string>]>) {
		it(`concurrent requests cannot exceed the ${label}`, async () => {
			await gen(); await publishAll();
			const s = svc(env), revsAll = await revsOfAll();
			const out = await Promise.allSettled(revsAll.map(r => reqOf(s, r)));
			assert.equal(out.filter(o => o.status === "fulfilled").length, 1);
			for (const o of out) if (o.status === "rejected") assert.equal((o.reason as any).code, "REPORT_PDF_BUSY");
			assert.equal(await countRows(), 1);
			assert.equal(jobs.length, 1);
		});
	}

	it("concurrent requests for the same report share one document and take one slot", async () => {
		await gen(); await publishAll();
		const s = svc({ REPORT_DOCUMENT_MAX_QUEUED_PER_SCHOOL: "1" }), rev = await revOf("a");
		const out = await Promise.all(Array.from({ length: 5 }, () => reqOf(s, rev)));
		assert.equal(out.filter(o => o.created).length, 1);
		assert.ok(out.every(o => o.state === "pending"));
		assert.equal(await countRows(), 1);
	});

	it("asking again for a failed document counts against the request rate", async () => {
		await gen(); await publishAll();
		const s = svc({ REPORT_DOCUMENT_REQUESTS_PER_WINDOW: "1", REPORT_DOCUMENT_WINDOW_SECONDS: "3600" }), rev = await revOf("a");
		await reqOf(s, rev);
		const claim = await run(() => docs.claim(jobs[0].job.documentId, 60_000, NOW));
		assert.ok(await run(() => docs.markFailed(claim!.id, claim!.attempts, "x", NOW)));
		await assert.rejects(reqOf(s, rev), (e: any) => e.statusCode === 429);
		assert.equal((await run(() => docs.byRevision(rev.id)))!.state, "failed");
	});

	it("concurrent workers cannot exceed the active cap", async () => {
		await gen(); await publishAll();
		let release!: () => void, rendering = 0;
		const gate = new Promise<void>(r => { release = r; });
		const s = svc({ REPORT_DOCUMENT_MAX_ACTIVE_PER_SCHOOL: "1" }, () => NOW, async () => { rendering++; await gate; return Buffer.from("%PDF-1.7 gated"); });
		for (const r of await revsOfAll()) await reqOf(s, r);
		const done: string[] = [];
		const all = Promise.all(jobs.map(j => run(() => s.run("sch", j.job.documentId)).then(o => { done.push(o); return o; })));
		for (let i = 0; i < 200 && done.length < 2; i++) await new Promise(r => setTimeout(r, 25));
		const whileHeld = [...done], started = rendering;
		release();
		await all;
		assert.deepEqual(whileHeld, ["deferred", "deferred"]);
		assert.equal(started, 1);
	});

	it("the active cap defers a job instead of failing it", async () => {
		await gen(); await publishAll();
		const s = svc({ REPORT_DOCUMENT_MAX_ACTIVE_PER_SCHOOL: "1" });
		await reqOf(s, await revOf("a")); await reqOf(s, await revOf("b"));
		await run(() => docs.claim(jobs[0].job.documentId, 600_000, NOW));
		assert.equal(await run(() => s.run("sch", jobs[1].job.documentId)), "deferred");
		assert.equal((await run(() => docs.byId(jobs[1].job.documentId)))!.attempts, 0);
	});

	it("use cases: only a permitted caller of a released card can request or download; every other case is the same not-found", async () => {
		await gen(); await publishAll();
		const c0 = await card("c");
		await run(() => t.unpublish.execute({ ids: [c0.id], reason: "Wrong marks" }, "sch", admin(), { userId: "w" }, LATER));
		const s = svc();
		const deps: any = { reportCardsRepository: t.repo, reportCardRevisionsRepository: t.revs, reportDocumentService: s };
		const requestUc = new RequestReportDocumentUseCase(deps), download = new DownloadReportDocumentUseCase(deps);
		const [a, b, c] = [await card("a"), await card("b"), await card("c")];
		const g2 = guardian("g2");
		const NF = (e: any) => e.statusCode === 404 && /Report card not found/.test(e.message);
		const ctx = (fn: () => Promise<unknown>) => run(() => require("../../src/infrastructure/database/prisma/tenant.context").TenantContext.run({ tenantSchema: school.schemaName, schoolId: "sch" }, fn));
		await assert.rejects(ctx(() => requestUc.execute(a.id, "sch", g2, { userId: "g2" })), NF);
		await assert.rejects(ctx(() => requestUc.execute(c.id, "sch", family(), { userId: "g1" })), NF);
		await assert.rejects(ctx(() => requestUc.execute("ghost", "sch", family(), { userId: "g1" })), NF);
		assert.equal(jobs.length, 0);
		assert.equal((await ctx(() => requestUc.execute(a.id, "sch", family(), { userId: "g1" })) as any).state, "pending");
		await assert.rejects(ctx(() => download.execute(a.id, family())), (e: any) => e.code === "REPORT_DOCUMENT_NOT_READY");
		await ctx(() => s.run("sch", jobs[0].job.documentId));
		const got: any = await ctx(() => download.execute(a.id, family()));
		assert.match(got.filename, /^A-Pupil-.*\.pdf$/);
		await assert.rejects(ctx(() => download.execute(a.id, g2)), NF);
		void b;
	});

	it("viewing a released card needs no document infrastructure and reports the document state", async () => {
		await gen(); await publishAll();
		const a = await card("a");
		const getUc = new GetReportCardUseCase({ reportCardsRepository: t.repo, reportCardBuilder: { currentFingerprint: async () => [] } as any, reportCardRevisionsRepository: t.revs, reportDocumentsRepository: docs });
		assert.deepEqual(((await run(() => getUc.execute(a.id, family()))) as any).document, { state: "not_requested" });
		const s = svc(); await reqOf(s, await revOf("a"));
		assert.deepEqual(((await run(() => getUc.execute(a.id, family()))) as any).document, { state: "pending" });
	});
	const LAPSED = new Date(NOW.getTime() + 10 * 60_000);
	const pdfs = () => [...objects.keys()].sort();

	for (const late of ["succeeds", "fails"] as const) {
		it(`W3 fence: a worker whose lease lapsed and then ${late} cannot alter the winning attempt`, async () => {
			await gen(); await publishAll();
			const rev = await revOf("a");
			let clock = NOW;
			const winner = svc({}, () => clock, async () => Buffer.from("%PDF-1.7 winner B"));
			const slow = svc({ REPORT_DOCUMENT_MAX_ATTEMPTS: "5" }, () => clock, async () => {
				clock = LAPSED;
				assert.equal(await winner.run("sch", jobs[0].job.documentId), "ready", "worker B");
				if (late === "fails") throw new Error("worker A dies");
				return Buffer.from("%PDF-1.7 stale A");
			});
			await reqOf(slow, rev);
			const id = jobs[0].job.documentId;
			reportPdfMetrics.reset();
			assert.equal(await run(() => slow.run("sch", id)), "skipped", "worker A neither succeeds, fails nor asks for a retry");
			const row = (await run(() => docs.byId(id)))!;
			assert.deepEqual([row.state, row.attempts, row.lastError, row.leaseUntil], ["ready", 2, null, null]);
			assert.deepEqual(pdfs(), [row.objectKey]);
			assert.equal((await run(() => winner.bytes(rev.id)))!.bytes.toString(), "%PDF-1.7 winner B");
			const outcomes = Object.keys(reportPdfMetrics.snapshot()).filter(k => k.startsWith("report_pdf_jobs"));
			assert.deepEqual(outcomes, ["report_pdf_jobs{kind=document,outcome=ready}"], "only B is counted");
		});
	}

	it("W3 fence: a replaced claim cannot renew, release, fail or complete the newer lease", async () => {
		await gen(); await publishAll();
		const s = svc(), rev = await revOf("a");
		await reqOf(s, rev); const id = jobs[0].job.documentId;
		const a = (await run(() => docs.claim(id, 60_000, NOW)))!;
		const b = (await run(() => docs.claim(id, 60_000, LAPSED)))!;
		const ready = { objectKey: "k", sha256: "h", byteSize: 1 };
		assert.equal(await run(() => docs.renewLease(id, a.attempts, 60_000, LAPSED)), false);
		assert.equal(await run(() => docs.releaseLease(id, a.attempts, "x", LAPSED)), false);
		assert.equal(await run(() => docs.markFailed(id, a.attempts, "x", LAPSED)), false);
		assert.equal(await run(() => docs.markReady(id, a.attempts, ready, LAPSED)), false);
		const row = (await run(() => docs.byId(id)))!;
		assert.deepEqual([row.state, row.lastError, row.leaseUntil!.getTime()], ["pending", null, b.leaseUntil!.getTime()]);
	});

	it("W3 fence: a lapsed lease cannot commit even when nobody has reclaimed", async () => {
		await gen(); await publishAll();
		const rev = await revOf("a");
		let clock = NOW;
		const s = svc({}, () => clock, async () => { clock = LAPSED; return Buffer.from("%PDF-1.7 too late"); });
		await reqOf(s, rev);
		assert.equal(await run(() => s.run("sch", jobs[0].job.documentId)), "skipped");
		assert.equal((await run(() => docs.byId(jobs[0].job.documentId)))!.state, "pending");
		assert.deepEqual(pdfs(), []);
	});

	it("W3 fence: a render longer than the lease window keeps its claim by renewing it", async () => {
		await gen(); await publishAll();
		const s = new ReportDocumentService({
			reportDocumentsRepository: new ReportDocumentsRepository(), reportCardRevisionsRepository: t.revs, reportSnapshotsRepository: t.snapshots,
			documentQueue: { enqueue: async (id: string, job: any) => { jobs.push({ id, job }); } },
			documentStore: { put: async (k: string, b: Buffer) => { objects.set(k, b); }, get: async (k: string) => objects.get(k) ?? null, remove: async (k: string) => { objects.delete(k); } },
			documentRender: { render: async () => { await new Promise(r => setTimeout(r, 2500)); return Buffer.from("%PDF-1.7 slow"); } },
			liveContext: { context: async () => { throw new Error("frozen look expected"); } }, controls: loadReportPdfControls({}),
		}, () => new Date(), 1500);
		const rev = await revOf("a");
		await reqOf(s, rev);
		assert.equal(await run(() => s.run("sch", jobs[0].job.documentId)), "ready");
	});

	it("W3 hash: same-length altered bytes read back from storage are never marked ready", async () => {
		await gen(); await publishAll();
		const rev = await revOf("a");
		const s = svc();
		await reqOf(s, rev); const id = jobs[0].job.documentId;
		const set = objects.set.bind(objects);
		objects.set = (k: string, b: Buffer) => set(k, Buffer.from(b.map((x, i) => (i === b.length - 1 ? x ^ 1 : x))));
		try { await assert.rejects(run(() => s.run("sch", id)), /could not be verified/); }
		finally { objects.set = set; }
		const row = (await run(() => docs.byId(id)))!;
		assert.deepEqual([row.state, row.objectKey, row.leaseUntil], ["pending", null, null]);
		assert.deepEqual(pdfs(), []);
	});

	it("W3 revision: a superseded revision is requested, reported and downloaded as itself, under the same visibility rules", async () => {
		await gen(); await publishAll();
		const a = await card("a");
		await run(() => t.amend.execute(a.id, "Typo", admin(), { userId: "x" }, LATER)); await publishIds([a.id], "p", LATER);
		const c0 = await card("c");
		await run(() => t.unpublish.execute({ ids: [c0.id], reason: "Wrong marks" }, "sch", admin(), { userId: "w" }, LATER));
		const [rev1, rev2] = await revisions(a.id);
		let n = 0;
		const s = svc({}, () => NOW, async () => Buffer.from("%PDF-1.7 render " + ++n));
		const deps: any = { reportCardsRepository: t.repo, reportCardRevisionsRepository: t.revs, reportDocumentService: s };
		const request = new RequestReportDocumentUseCase(deps), status = new ReportDocumentStatusUseCase(deps), download = new DownloadReportDocumentUseCase(deps);
		const ctx = <T>(fn: () => Promise<T>) => run(() => require("../../src/infrastructure/database/prisma/tenant.context").TenantContext.run({ tenantSchema: school.schemaName, schoolId: "sch" }, fn) as Promise<T>);
		// The current revision (the default) is ready first; revision 1 must not borrow it.
		await ctx(() => request.execute(a.id, "sch", family(), { userId: "g1" }));
		await ctx(() => s.run("sch", jobs[0].job.documentId));
		await assert.rejects(ctx(() => download.execute(a.id, family(), 1)), (e: any) => e.code === "REPORT_DOCUMENT_NOT_READY");
		assert.deepEqual(await ctx(() => status.execute(a.id, family(), 1)), { state: "not_requested" });
		await ctx(() => request.execute(a.id, "sch", family(), { userId: "g1" }, 1));
		await ctx(() => s.run("sch", jobs[1].job.documentId));
		assert.equal((await run(() => docs.byId(jobs[1].job.documentId)))!.revisionId, rev1.id);
		assert.equal((await run(() => docs.byId(jobs[0].job.documentId)))!.revisionId, rev2.id);
		const text = async (rev?: number) => (await ctx(() => download.execute(a.id, family(), rev))).buffer.toString();
		assert.deepEqual([await text(1), await text(2), await text()], ["%PDF-1.7 render 2", "%PDF-1.7 render 1", "%PDF-1.7 render 1"]);
		const NF = (e: any) => e.statusCode === 404 && /Report card not found/.test(e.message);
		for (const [cardId, who, rev] of [[a.id, guardian("g2"), 1], [a.id, family(), 9], [c0.id, family(), 1], [c0.id, admin(), 1]] as const) {
			await assert.rejects(ctx(() => request.execute(cardId, "sch", who, { userId: "u" }, rev)), NF);
			await assert.rejects(ctx(() => status.execute(cardId, who, rev)), NF);
			await assert.rejects(ctx(() => download.execute(cardId, who, rev)), NF);
		}
	});

	it("W3 revision: the controller passes ?revision to request, status and download", async () => {
		const seen: unknown[] = [];
		const spy = (result: unknown) => ({ execute: async (...args: unknown[]) => { seen.push(args[args.length - 1]); return result; } });
		const c = new ReportCardController({ requestReportDocumentUseCase: spy({ state: "pending" }), reportDocumentStatusUseCase: spy({ state: "ready" }), downloadReportDocumentUseCase: spy({ buffer: Buffer.alloc(0), filename: "a.pdf" }) } as any);
		const req: any = { params: { id: "0b6f6c1e-7a43-4e6f-9d2a-1c9f3b0a5e11" }, query: { revision: "1" }, schoolId: "sch", access: family(), auth: { userId: "g1", access: family() } };
		const res: any = { status: () => res, json: () => res, send: () => res, setHeader: () => res };
		const errors: unknown[] = [];
		for (const handler of [c.requestDocument, c.documentStatus, c.downloadDocument]) await handler(req, res, (e: unknown) => { errors.push(e); });
		assert.deepEqual([errors, seen], [[], [1, 1, 1]]);
	});
});
