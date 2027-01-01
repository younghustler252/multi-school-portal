/*
| R2.4 W2: frozen template and branding snapshots on a REAL school database (real repositories, real transactions, real triggers).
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
import { templateDataFor, ReportCardRenderer, frozenPresentation } from "../../src/modules/report-cards/services/report-card-renderer.service";
import { PdfCacheService } from "../../src/modules/report-cards/services/pdf-cache.service";
import { loadClassPdfItems } from "../../src/modules/report-cards/services/class-pdf-items";
import { ClassPdfUseCase, ClassPdfJobRunner } from "../../src/modules/report-cards/usecases/report-card-render.usecases";
import { ReportDocumentService } from "../../src/modules/report-cards/services/report-document.service";
import { ReportDocumentsRepository } from "../../src/modules/report-cards/repositories/report-documents.repository";
import { loadReportPdfControls } from "../../src/modules/report-cards/services/report-pdf-controls";
import { PdfGeneratorService } from "../../src/infrastructure/pdf/pdf-generator.service";
import { rendererFor, useRenderVersionForTests } from "../../src/infrastructure/pdf/render-versions";
import { releasedContent } from "../../src/modules/report-cards/services/released-report.view";
import { classTeacher } from "./helpers";

import { ReleaseSnapshotService } from "../../src/modules/report-cards/services/release-snapshot.service";
import { ReportSnapshotsRepository } from "../../src/modules/report-cards/repositories/report-snapshots.repository";
import { TemplateAssignmentsRepository } from "../../src/modules/report-cards/repositories/template-assignments.repository";
import { ReportsClassPlaces } from "../../src/modules/report-cards/services/class-places";
describe("R2.4 W2 frozen snapshots (real database)", { skip: dbTestsEnabled ? false : skipReason }, () => {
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
			repo, revs, lifecycle, settings, snapshots, assignments,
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



	const rows = (sql: string, ...p: unknown[]) => run(() => db().$queryRawUnsafe(sql, ...p)) as Promise<any[]>;

	it("a release stamps the class's revisions with one template version and one branding snapshot, resolved at release", async () => {
		await gen(); await publishAll();
		const a = await card("a"); const [rev] = await revisions(a.id);
		assert.ok(rev.templateVersionId && rev.brandingSnapshotId);
		const [tv] = await rows(`SELECT "templateKey" FROM "ReportTemplateVersion" WHERE id = $1`, rev.templateVersionId);
		const [bs] = await rows(`SELECT data FROM "ReportBrandingSnapshot" WHERE id = $1`, rev.brandingSnapshotId);
		assert.equal(tv.templateKey, "modern"); assert.equal(bs.data.school.motto, "Old motto");
		const all = await run(() => db().reportCardRevision.findMany({ select: { templateVersionId: true, brandingSnapshotId: true } }));
		assert.equal(new Set(all.map((r: any) => r.brandingSnapshotId)).size, 1);
		assert.equal((await rows(`SELECT 1 FROM "ReportBrandingSnapshot"`)).length, 1);
	});

	it("later settings or assignment changes never touch a released revision; the amendment gets the new look", async () => {
		await gen(); await publishAll();
		const a = await card("a"); const [first] = await revisions(a.id);
		t.settings.motto = "New motto"; t.settings.reportCardTemplate = "minimal";
		await run(() => t.assignments.upsert({ scopeType: "class", scopeId: "c1", termId: "", templateKey: "classic", actorId: null }));
		const [still] = await revisions(a.id);
		assert.deepEqual([still.templateVersionId, still.brandingSnapshotId], [first.templateVersionId, first.brandingSnapshotId]);
		await run(() => t.amend.execute(a.id, "Typo", admin(), { userId: "x" }, LATER)); await publishIds([a.id], "p", LATER);
		const [, second] = await revisions(a.id);
		assert.notEqual(second.brandingSnapshotId, first.brandingSnapshotId);
		const [tv] = await rows(`SELECT "templateKey" FROM "ReportTemplateVersion" WHERE id = $1`, second.templateVersionId);
		assert.equal(tv.templateKey, "classic");
		assert.equal((await revisions(a.id))[0].brandingSnapshotId, first.brandingSnapshotId);
	});

	it("snapshots are immutable and a released revision's ids cannot be changed or cleared", async () => {
		await gen(); await publishAll();
		const a = await card("a"); const [rev] = await revisions(a.id);
		await assert.rejects(rows(`UPDATE "ReportBrandingSnapshot" SET data = '{}'::jsonb WHERE id = $1`, rev.brandingSnapshotId), /immutable/);
		await assert.rejects(rows(`DELETE FROM "ReportTemplateVersion" WHERE id = $1`, rev.templateVersionId), /immutable/);
		await assert.rejects(rows(`UPDATE "ReportCardRevision" SET "brandingSnapshotId" = NULL, "templateVersionId" = NULL WHERE id = $1`, rev.id), /cannot change/);
	});

	it("an unrelated update of an approved revision cannot stamp snapshots outside the release move", async () => {
		await gen();
		const a = await card("a");
		await run(() => approveCards(t.lifecycle, [a.id], { now: NOW }));
		const [draft] = await revisions(a.id);
		assert.equal(draft.status, "approved");
		const tv = await run(() => t.snapshots.ensureTemplateVersion("classic", "1", {})), bs = await run(() => t.snapshots.ensureBranding({ school: { name: "x", logoUrl: null, motto: null, address: null }, branding: { primaryColor: "#000", secondaryColor: null, stampUrl: null, signatureUrl: null }, letterhead: null }));
		await assert.rejects(rows(`UPDATE "ReportCardRevision" SET "templateVersionId" = $1, "brandingSnapshotId" = $2 WHERE id = $3`, tv, bs, draft.id), /cannot change|only the stamps/);
	});

	it("resolution order: class beats level beats branch beats school; a term-specific assignment beats an unrestricted one", async () => {
		const { resolveTemplateKey } = await import("../../src/modules/report-cards/domain/template-resolution");
		const A = (scopeType: any, scopeId: string, templateKey: string, termId = "") => ({ id: scopeType + scopeId + termId, scopeType, scopeId, termId, templateKey, createdAt: new Date(), updatedAt: new Date() });
		const place = { classId: "c", level: "JSS1", branchId: "b" };
		assert.equal(resolveTemplateKey([], place, "t", "classic").key, "classic");
		assert.equal(resolveTemplateKey([A("branch", "b", "modern")], place, "t", "classic").key, "modern");
		assert.equal(resolveTemplateKey([A("branch", "b", "modern"), A("level", "JSS1", "minimal")], place, "t", "classic").key, "minimal");
		assert.equal(resolveTemplateKey([A("level", "JSS1", "minimal"), A("class", "c", "modern", "t")], place, "t", "classic").key, "modern");
		assert.equal(resolveTemplateKey([A("class", "c", "modern", "t"), A("class", "c", "minimal")], place, "other", "classic").key, "minimal");
		assert.equal(resolveTemplateKey([A("class", "c", "modern", "t2")], place, "t", "classic").source, "school");
	});

	/** A renderer and class-PDF stack over the real snapshot rows, recording what would be printed. */
	const printer = () => {
		const html = new PdfGeneratorService(), printed: Array<{ version: string; html: string }> = [], cache = new Map<string, Buffer>();
		const record = (version: string, out: string) => { printed.push({ version, html: out }); return Buffer.from("%PDF-" + printed.length); };
		const pdfCacheService = new PdfCacheService({ get: async k => cache.get(k) ?? null, put: async (k, b) => { cache.set(k, b); }, listFolder: async () => [], deleteMany: async () => undefined });
		const renderer = new ReportCardRenderer({
			schoolRepository: { findById: async () => ({ name: "Sch", logoUrl: null }) } as any, schoolSettingsRepository: { find: async () => t.settings } as any,
			entitlementsService: { checkFeature: async () => ({ allowed: false }) }, allowedImageHosts: [], pdfCacheService,
			pdfGeneratorService: {
				html: html.html.bind(html),
				generateReportCardsPdf: async (n: string, list: any[], _h: string[], v: string) => record(v, html.htmlMany(n, list, v)),
				generateReportCardPdf: async (n: string, data: any, _h: string[], v: string) => record(v, html.html(n, data, v)),
			} as any,
		});
		return { renderer, pdfCacheService, printed };
	};
	const UPGRADED = { many: () => "<p>UPGRADED LAYOUT</p>", sections: () => "<p>UPGRADED LAYOUT</p>" };

	it("after a renderer upgrade, a released revision still prints with the version it was released with; a new release gets the new one", async () => {
		await gen(); await publishAll();
		const a = await card("a"); const [first] = await revisions(a.id);
		const undo = useRenderVersionForTests("2", UPGRADED);
		try {
			const p = printer();
			const { items } = await run(() => loadClassPdfItems(t.repo, "term1", "c1", "published", { revisions: t.revs, snapshots: t.snapshots }));
			await run(() => p.renderer.classPdf("sch", "term1", "c1", items));
			assert.equal(p.printed[0].version, "1");
			assert.ok(!p.printed[0].html.includes("UPGRADED"));

			const jobs: any[] = [], seen: string[] = [], objects = new Map<string, Buffer>();
			const docs = new ReportDocumentService({
				reportDocumentsRepository: new ReportDocumentsRepository(), reportCardRevisionsRepository: t.revs, reportSnapshotsRepository: t.snapshots,
				documentQueue: { enqueue: async (_id, job) => { jobs.push(job); } }, documentStore: { put: async (k, b) => { objects.set(k, b); }, get: async k => objects.get(k) ?? null, remove: async k => { objects.delete(k); } },
				documentRender: { render: async (_k, _d, version) => { seen.push(version); return Buffer.from("%PDF x"); } },
				liveContext: { context: async () => { throw new Error("a frozen revision must not read the live look"); } }, controls: loadReportPdfControls({}),
			});
			await run(() => docs.request({ revision: first, schoolId: "sch", tenantSchema: "x", userId: "u" }));
			await run(() => docs.run("sch", jobs[0].documentId));
			assert.deepEqual(seen, ["1"]);
			assert.equal((await rows(`SELECT "renderVersion" FROM "ReportDocument"`))[0].renderVersion, "1");

			await run(() => t.amend.execute(a.id, "Typo", admin(), { userId: "x" }, LATER)); await publishIds([a.id], "p", LATER);
			const [, second] = await revisions(a.id);
			const frozen = await run(() => t.snapshots.loadFrozen(second.templateVersionId, second.brandingSnapshotId));
			assert.equal(frozenPresentation(frozen!.template, frozen!.branding).renderVersion, "2");
		} finally { undo(); }
	});

	it("a version that is no longer registered is refused, never printed with another renderer", () => {
		assert.throws(() => rendererFor("0"), (e: any) => e.code === "REPORT_RENDER_VERSION_UNSUPPORTED");
	});

	it("the class-PDF worker prints released cards with their frozen look, under the hash the request looks for", async () => {
		await gen(); await publishAll();
		t.settings.motto = "New motto";
		const p = printer(), queued: any[] = [];
		const deps = { reportCardsRepository: t.repo, reportCardRenderer: p.renderer, reportCardRevisionsRepository: t.revs, reportSnapshotsRepository: t.snapshots };
		const request = new ClassPdfUseCase({ ...deps, pdfCacheService: p.pdfCacheService, classPdfQueue: { enqueue: async (_id, job) => { queued.push(job); }, find: async () => null }, controls: loadReportPdfControls({}) });
		const ask = () => run(() => request.execute({ classId: "c1", termId: "term1", include: "published" } as any, "sch", school.schemaName, admin()));
		assert.equal((await ask()).status, "queued");
		assert.equal(queued[0].template, undefined);
		await run(() => new ClassPdfJobRunner(deps).run("sch", "term1", "c1", queued[0].include, queued[0].template));
		assert.ok(p.printed[0].html.includes("Old motto") && !p.printed[0].html.includes("New motto"));
		assert.equal((await ask()).status, "ready");
	});
});
