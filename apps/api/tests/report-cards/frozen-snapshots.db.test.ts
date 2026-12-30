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
import { templateDataFor } from "../../src/modules/report-cards/services/report-card-renderer.service";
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
});
