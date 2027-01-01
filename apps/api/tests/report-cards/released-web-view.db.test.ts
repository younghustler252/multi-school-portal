/*
| R2.4 W1: the released-revision web view on a REAL school database (real repositories, real transactions, real triggers).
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

describe("R2.4 W1 released-revision web view (real database)", { skip: dbTestsEnabled ? false : skipReason }, () => {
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
		const release = new ReportCardReleaseService({ reportCardsRepository: repo, reportCardRevisionsRepository: revs, reportCardBuilder: builder, reportCardLifecycleService: lifecycle });
		const deps = { reportCardsRepository: repo, reportCardReleaseService: release, reportCardLifecycleService: lifecycle, reportCardNotifier: noNotify, auditService: svc };
		const read = { reportCardsRepository: repo, reportCardBuilder: builder, reportCardRevisionsRepository: revs };
		return {
			repo, revs, lifecycle,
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


	const NOT_FOUND = (e: any) => e.statusCode === 404 && /Report card not found/.test(e.message);
	const student = (me: string) => access({ persona: "STUDENT", me, can: ["report_cards.view"], scopes: { "report_cards.view": "OWN" } });
	const staff = () => access({ can: ["report_cards.view"] });
	const amendAndRelease = async (id: string, reason = "Typo") => { await run(() => t.amend.execute(id, reason, admin(), { userId: "x" }, LATER)); await publishIds([id], "p", LATER); };
	const strip = (v: any) => { const { status, unpublishReason, stale, staleReason, can, ...rest } = v; return rest; };

	it("a family reads only the current released revision of its own child, with a current revision block", async () => {
		await gen(); await publishAll();
		const a = await card("a"); const [first] = await revisions(a.id);
		const got: any = await run(() => t.get.execute(a.id, family()));
		assert.deepEqual(got.revision, { number: 1, state: "current", releasedAt: first.releasedAt, supersededAt: null, currentNumber: 1 });
		assert.deepEqual(got.snapshot, first.snapshot);
		assert.deepEqual((await listFor(family())).data.map((r: any) => r.student.id), ["a"]);
	});

	it("an amendment moves the current view to the new released revision; the old one stays reachable, labelled superseded, with its own content", async () => {
		await gen(); await publishAll();
		const a = await card("a"); const [first] = await revisions(a.id);
		await run(() => t.remarks.execute(a.id, { teacherRemark: "Improved" }, "sch", admin(), { userId: "u" })).catch(() => undefined);
		await amendAndRelease(a.id);
		const [, second] = await revisions(a.id);
		const now: any = await run(() => t.get.execute(a.id, family()));
		assert.deepEqual([now.revision.number, now.revision.state, now.revision.currentNumber, now.amended], [2, "current", 2, true]);
		assert.deepEqual(now.snapshot, second.snapshot);
		const old: any = await run(() => t.get.execute(a.id, family(), 1));
		assert.deepEqual([old.revision.number, old.revision.state, old.revision.currentNumber, old.amended], [1, "superseded", 2, false]);
		assert.ok(old.revision.supersededAt);
		assert.deepEqual(old.snapshot, first.snapshot);
		const h: any = await run(() => t.history.execute(a.id, family()));
		assert.deepEqual(h.versions.map((v: any) => [v.revision, v.state]), [[1, "superseded"], [2, "current"]]);
		assert.deepEqual((await run(() => t.get.execute(a.id, family(), 2)) as any).revision.state, "current");
	});

	it("an open amendment never changes what staff or family read: both get the released revision, not the mutable mirror", async () => {
		await gen(); await publishAll();
		const a = await card("a"); const [first] = await revisions(a.id);
		await run(() => t.amend.execute(a.id, "Typo", admin(), { userId: "x" }, LATER));
		await run(() => t.remarks.execute(a.id, { teacherRemark: "OPEN DRAFT ONLY" }, "sch", admin(), { userId: "u" }));
		world.scores.sm.a = [5, 5]; await gen(["a"], LATER);
		const fam: any = await run(() => t.get.execute(a.id, family()));
		const stf: any = await run(() => t.get.execute(a.id, staff()));
		assert.deepEqual(strip(stf), strip(fam));
		assert.deepEqual([stf.teacherRemark, stf.totalScore], [null, first.totalScore]);
		assert.deepEqual(stf.snapshot, first.snapshot);
		assert.ok(!/OPEN DRAFT ONLY/.test(JSON.stringify([fam, stf])));
	});

	it("staff reads keep their scope: a teacher who does not lead the class gets the same not-found as for an unknown card", async () => {
		await gen(); await publishAll();
		const a = await card("a");
		await assert.rejects(run(() => t.get.execute(a.id, classTeacher("someone-else"))), NOT_FOUND);
		await assert.rejects(run(() => t.get.execute("ghost", classTeacher("someone-else"))), NOT_FOUND);
		assert.ok(await run(() => t.get.execute(a.id, staff())));
	});

	it("another child, a student's own card, an unknown id, a draft-only card, a withdrawn-only card and a bad revision are all the same not-found", async () => {
		await gen(["a", "b"]); await publishIds(undefined, "p", NOW);
		await gen(["c"]);
		const [a, b, c] = [await card("a"), await card("b"), await card("c")];
		await run(() => t.unpublish.execute({ ids: [b.id], reason: "Secret withdrawal reason" }, "sch", admin(), { userId: "w" }, LATER));
		const g2 = guardian("g2");
		const seen = new Set<string>();
		const probe = async (fn: () => Promise<unknown>) => { await assert.rejects(run(fn), (e: any) => { seen.add(`${e.statusCode}|${e.message}`); return NOT_FOUND(e); }); };
		await probe(() => t.get.execute(a.id, g2));
		await probe(() => t.get.execute("ghost", g2));
		await probe(() => t.get.execute(c.id, family()));
		await probe(() => t.get.execute(b.id, guardian("g2")));
		await probe(() => t.get.execute(a.id, student("b")));
		await probe(() => t.get.execute(a.id, family(), 7));
		await probe(() => t.get.execute(a.id, family(), 2));
		await probe(() => t.history.execute(b.id, guardian("g2")));
		assert.equal(seen.size, 1);
	});

	it("a draft revision of an amended card is not reachable by number, and neither is a withdrawn one", async () => {
		await gen(); await publishAll();
		const a = await card("a");
		await run(() => t.amend.execute(a.id, "Typo", admin(), { userId: "x" }, LATER));
		await assert.rejects(run(() => t.get.execute(a.id, family(), 2)), NOT_FOUND);
		await publishIds([a.id], "p", LATER);
		await run(() => t.unpublish.execute({ ids: [a.id], reason: "Wrong again" }, "sch", admin(), { userId: "w" }, new Date("2026-11-01T09:00:00Z")));
		for (const n of [1, 2, 3]) await assert.rejects(run(() => t.get.execute(a.id, family(), n)), NOT_FOUND);
	});

	it("withdrawal hides the card from families without deleting any revision or action row", async () => {
		await gen(); await publishAll();
		const a = await card("a");
		await amendAndRelease(a.id);
		const counts = () => run(async () => [await db().reportCardRevision.count({ where: { reportCardId: a.id } }), await db().reportCardAction.count({ where: { reportCardId: a.id } })]);
		const before = await counts();
		await run(() => t.unpublish.execute({ ids: [a.id], reason: "Secret withdrawal reason" }, "sch", admin(), { userId: "w" }, new Date("2026-11-01T09:00:00Z")));
		const after = await counts();
		assert.equal(after[0], before[0] + 1);
		assert.ok(after[1] > before[1]);
		await assert.rejects(run(() => t.get.execute(a.id, family())), NOT_FOUND);
		await assert.rejects(run(() => t.history.execute(a.id, family())), NOT_FOUND);
		assert.deepEqual((await revisions(a.id)).map((r: any) => r.status), ["superseded", "withdrawn", "draft"]);
	});

	it("no family response, current or superseded, carries review workflow or internal metadata", async () => {
		await gen(); await publishAll();
		const a = await card("a");
		await amendAndRelease(a.id, "Secret reason");
		const cur: any = await run(() => t.get.execute(a.id, family()));
		const old: any = await run(() => t.get.execute(a.id, family(), 1));
		const row = (await listFor(family())).data[0];
		const hist: any = await run(() => t.history.execute(a.id, family()));
		const j = JSON.stringify([cur, old, row, hist]);
		assert.ok(!FORBIDDEN.test(j) && !/Secret reason|"x"|"p"|under_review|submitted|returned|approved|withdrawn|discarded/.test(j));
		assert.deepEqual(keys(cur.revision), ["currentNumber", "number", "releasedAt", "state", "supersededAt"]);
		assert.deepEqual(keys(old), keys(cur));
	});

	it("web view and PDF come from one canonical view model: the same fixture yields the same report in the page and in the template data", async () => {
		await gen(); await publishAll();
		const a = await card("a");
		await amendAndRelease(a.id);
		const [, rev] = await revisions(a.id);
		const ctx: any = { school: { name: "S", logoUrl: null, motto: null, address: null }, branding: { primaryColor: "#000", secondaryColor: null, stampUrl: null, signatureUrl: null } };
		const c = releasedContent(rev);
		const pdf = templateDataFor(c.snapshot!, { teacherRemark: c.teacherRemark, principalRemark: c.principalRemark }, ctx, false);
		for (const who of [family(), staff()]) {
			const page: any = await run(() => t.get.execute(a.id, who));
			const s = page.snapshot;
			assert.deepEqual(s.result.subjects.map((x: any) => [x.subjectName, x.total, x.grade, x.remark, x.position, x.outOf]), pdf.subjects.map(x => [x.subjectName, x.total, x.grade, x.remark, x.position, x.outOf]));
			assert.deepEqual([page.totalScore, page.averageScore, page.position, page.outOf, page.teacherRemark, page.principalRemark], [pdf.totalScore, pdf.averageScore, pdf.position, pdf.totalStudents, pdf.teacherRemark, pdf.principalRemark]);
			assert.deepEqual([s.student.firstName, s.student.lastName, s.class.name, s.term, s.session, s.result.overallGrade?.grade ?? null, s.attendance], [pdf.student.firstName, pdf.student.lastName, pdf.className, pdf.termName, pdf.sessionName, pdf.overallGrade?.grade ?? null, pdf.attendance]);
		}
	});

	it("viewing needs no queue, Redis, browser, PDF cache, storage or plan feature: the read use cases are built from the repositories alone and the route has no entitlement gate", async () => {
		await gen(); await publishAll();
		const a = await card("a");
		const bare = new GetReportCardUseCase({ reportCardsRepository: t.repo, reportCardBuilder: { currentFingerprint: async () => [] } as any, reportCardRevisionsRepository: t.revs });
		const throwing = new Proxy({}, { get: () => { throw new Error("web view must not touch this"); } }) as any;
		assert.ok(await run(() => bare.execute(a.id, family())));
		assert.ok(await run(() => new ReportCardHistoryUseCase({ reportCardsRepository: t.repo, reportCardBuilder: throwing, reportCardRevisionsRepository: t.revs }).execute(a.id, family())));
		const root = join(__dirname, "../../src/modules/report-cards");
		for (const f of ["usecases/report-cards-read.usecases.ts", "services/released-report.view.ts", "services/family-projection.ts"]) {
			const text = readFileSync(join(root, f), "utf8");
			const imports = text.split("\n").filter(l => /^import /.test(l)).join("\n");
			assert.ok(!/bullmq|ioredis|redis|queue|puppeteer|playwright|browser|pdf|storage|entitlement|renderer/i.test(imports), `${f} imports a PDF/queue dependency`);
		}
		const routes = readFileSync(join(root, "routes/report-card.routes.ts"), "utf8").split("\n");
		for (const line of routes.filter(l => /\.get\(\s*"\/:id(\/history)?"/.test(l))) assert.ok(!/requireFeature/.test(line), line);
		assert.equal(routes.filter(l => /\.get\(\s*"\/:id(\/history)?"/.test(l)).length, 2);
	});
});
