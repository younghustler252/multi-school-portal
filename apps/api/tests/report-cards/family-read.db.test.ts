/*
| R2.2 piece 3: the revision lifecycle services on a REAL school database (real repositories, real transactions, real triggers).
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

describe("family report-card reads follow releasedRevisionId (real database)", { skip: dbTestsEnabled ? false : skipReason }, () => {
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

	it("the current report is the one releasedRevisionId points at: a newer open draft, even with different remarks and marks, never replaces or leaks into it", async () => {
		await gen(); await publishAll();
		const a = await card("a"); const [first] = await revisions(a.id);
		await run(() => t.amend.execute(a.id, "Mark typed wrongly", admin(), { userId: "amender" }, LATER));
		await run(() => t.remarks.execute(a.id, { teacherRemark: "SECRET DRAFT REMARK" }, "sch", admin(), { userId: "u" }));
		world.scores.sm.a = [5, 5]; await gen(["a"], LATER);
		const [, draft] = await revisions(a.id);
		assert.equal(draft.status, "draft"); assert.equal(draft.teacherRemark, "SECRET DRAFT REMARK");
		const got: any = await run(() => t.get.execute(a.id, family()));
		assert.deepEqual([got.teacherRemark, got.totalScore, got.position, got.amended], [null, first.totalScore, first.position, false]);
		assert.deepEqual(got.snapshot, first.snapshot);
		assert.equal(new Date(got.publishedAt).getTime(), NOW.getTime());
		const row = (await listFor(family())).data[0];
		assert.deepEqual([row.id, row.totalScore, row.publishedAt.getTime()], [a.id, first.totalScore, NOW.getTime()]);
		assert.ok(!/SECRET DRAFT REMARK/.test(JSON.stringify([got, row, await run(() => t.history.execute(a.id, family()))])));
	});

	it("a card with no released pointer is invisible to families on every read, even while an open draft exists", async () => {
		await gen();
		const b = await card("b");
		assert.equal(b.releasedRevisionId, null); assert.ok(b.openRevisionId);
		const fam = guardian("g2");
		await assert.rejects(run(() => t.get.execute(b.id, fam)), /not found/i);
		await assert.rejects(run(() => t.history.execute(b.id, fam)), /not found/i);
		assert.deepEqual((await listFor(fam)).data, []);
		await publishAll();
		const a = await card("a");
		await run(() => t.unpublish.execute({ ids: [a.id], reason: "Wrong marks" }, "sch", admin(), { userId: "w" }, LATER));
		assert.equal((await card("a")).releasedRevisionId, null);
		await assert.rejects(run(() => t.get.execute(a.id, family())), /not found/i);
		await assert.rejects(run(() => t.history.execute(a.id, family())), /not found/i);
		assert.deepEqual((await listFor(family())).data, []);
	});

	it("withdrawing the current revision hides the whole card from families (current view and history) while every revision stays stored and staff can still see the history", async () => {
		await gen(); await publishAll();
		const a = await card("a");
		await run(() => t.amend.execute(a.id, "Fix one", admin(), { userId: "x" }, LATER));
		await publishIds([a.id], "p", LATER);
		await run(() => t.unpublish.execute({ ids: [a.id], reason: "Secret withdrawal reason" }, "sch", admin(), { userId: "w" }, new Date("2026-11-01T09:00:00Z")));
		assert.deepEqual((await revisions(a.id)).map((r: any) => [r.revisionNumber, r.status]), [[1, "superseded"], [2, "withdrawn"], [3, "draft"]]);
		assert.equal((await card("a")).releasedRevisionId, null);
		await assert.rejects(run(() => t.get.execute(a.id, family())), /not found/i);
		assert.deepEqual((await listFor(family())).data, []);
		await assert.rejects(run(() => t.history.execute(a.id, family())), (e: any) => e.statusCode === 404 && /Report card not found/.test(e.message));
		await assert.rejects(run(() => t.get.execute(a.id, family(), 1)), (e: any) => e.statusCode === 404 && /Report card not found/.test(e.message));
		await assert.rejects(run(() => t.history.execute(a.id, guardian("g2"))), /not found/i);
		await assert.rejects(run(() => t.history.execute(a.id, access({ persona: "STUDENT", me: "a", can: ["report_cards.view"], scopes: { "report_cards.view": "OWN" } }))), /not found/i);
		const staffHistory: any = await run(() => t.history.execute(a.id, admin()));
		assert.deepEqual(staffHistory.versions.map((v: any) => [v.revision, v.current]), [[1, false]]);
	});

	it("when the only release is withdrawn there is no history to show: not found, with no withdrawn content or reason", async () => {
		await gen(); await publishAll();
		const a = await card("a");
		await run(() => t.unpublish.execute({ ids: [a.id], reason: "Secret withdrawal reason" }, "sch", admin(), { userId: "w" }, LATER));
		await assert.rejects(run(() => t.history.execute(a.id, family())), (e: any) => e.statusCode === 404 && !/Secret/.test(e.message));
		await assert.rejects(run(() => t.history.execute(a.id, guardian("g2"))), /not found/i);
		await assert.rejects(run(() => t.history.execute("ghost", family())), /not found/i);
	});

	it("the pointer cannot be aimed at another card's revision or at a revision that is not released (database invariants)", async () => {
		await gen(); await publishAll();
		const a = await card("a"), b = await card("b");
		const [bRev] = await revisions(b.id);
		await assert.rejects(run(() => db().$executeRawUnsafe(`UPDATE "ReportCard" SET "releasedRevisionId" = '${bRev.id}' WHERE "id" = '${a.id}'`)));
		await run(() => t.amend.execute(a.id, "Wrong CA", admin(), { userId: "amender" }, LATER));
		const [, open] = await revisions(a.id);
		await assert.rejects(run(() => db().$transaction(async (tx: any) => { await tx.$executeRawUnsafe(`UPDATE "ReportCard" SET "releasedRevisionId" = '${open.id}' WHERE "id" = '${a.id}'`); })));
		const got: any = await run(() => t.get.execute(a.id, family()));
		assert.equal(got.snapshot.student.id, "a");
	});

	it("history lists only released and superseded versions, oldest first, with the amended label and date; withdrawn and open versions are omitted", async () => {
		await gen(); await publishAll();
		const a = await card("a");
		const amendAndRelease = async (why: string, when: Date) => {
			await run(() => t.amend.execute(a.id, why, admin(), { userId: "amender" }, when));
			await publishIds([a.id], "publisher-2", when);
		};
		await amendAndRelease("First fix", LATER);
		await amendAndRelease("Second fix", new Date("2026-11-01T09:00:00Z"));
		await run(() => t.amend.execute(a.id, "Third, still open", admin(), { userId: "amender" }, new Date("2026-11-02T09:00:00Z")));
		const h: any = await run(() => t.history.execute(a.id, family()));
		assert.deepEqual(h.versions.map((v: any) => [v.revision, v.current, v.amended]), [[1, false, false], [2, false, true], [3, true, true]]);
		assert.equal(h.current, 3);
		assert.equal(new Date(h.versions[1].amendedAt).getTime(), LATER.getTime());
		assert.equal(new Date(h.versions[2].amendedAt).getTime(), new Date("2026-11-01T09:00:00Z").getTime());
		assert.equal(h.versions[0].amendedAt, null);
		const dbRevs = await revisions(a.id);
		assert.deepEqual(dbRevs.map((r: any) => r.status), ["superseded", "superseded", "released", "draft"]);
		assert.ok(!/First fix|Second fix|Third/.test(JSON.stringify(h)) && !FORBIDDEN.test(JSON.stringify(h)));
	});

	it("a withdrawn revision never appears as current or as history, and the later re-release is current with the earlier released versions kept", async () => {
		await gen(); await publishAll();
		const a = await card("a");
		await run(() => t.amend.execute(a.id, "Fix one", admin(), { userId: "x" }, LATER));
		await publishIds([a.id], "p", LATER);
		await run(() => t.unpublish.execute({ ids: [a.id], reason: "Bad data" }, "sch", admin(), { userId: "w" }, new Date("2026-11-01T09:00:00Z")));
		await publishIds([a.id], "p", new Date("2026-11-02T09:00:00Z"));
		const h: any = await run(() => t.history.execute(a.id, family()));
		const statuses = (await revisions(a.id)).map((r: any) => [r.revisionNumber, r.status]);
		assert.deepEqual(statuses, [[1, "superseded"], [2, "withdrawn"], [3, "released"]]);
		assert.deepEqual(h.versions.map((v: any) => v.revision), [1, 3]);
		assert.equal(h.current, 3);
		assert.ok(!/Bad data/.test(JSON.stringify(h)));
	});

	it("family responses are explicit allowlists: no internal status, reason, staff id, hash or workflow field in the list, card or history", async () => {
		await gen(); await publishAll();
		const a = await card("a");
		await run(() => t.amend.execute(a.id, "Secret reason", admin(), { userId: "staff-9" }, LATER));
		await publishIds([a.id], "staff-9", LATER);
		const got: any = await run(() => t.get.execute(a.id, family()));
		const row = (await listFor(family())).data[0];
		const hist: any = await run(() => t.history.execute(a.id, family()));
		assert.deepEqual(keys(got), ["amended", "amendedAt", "averageScore", "can", "class", "generatedAt", "id", "outOf", "position", "principalRemark", "publishedAt", "revision", "snapshot", "status", "student", "teacherRemark", "term", "totalScore"]);
		assert.deepEqual(keys(row), ["amended", "amendedAt", "averageScore", "class", "id", "missingSubjects", "outOf", "position", "publishedAt", "status", "student", "subjects", "term", "totalScore"]);
		assert.deepEqual(keys(hist), ["current", "id", "student", "term", "versions"]);
		assert.deepEqual(keys(hist.versions[0]), ["amended", "amendedAt", "averageScore", "current", "outOf", "position", "releasedAt", "revision", "state", "totalScore"]);
		for (const x of [got, row, hist]) { const j = JSON.stringify(x); assert.ok(!FORBIDDEN.test(j) && !/Secret reason|staff-9/.test(j)); }
		assert.deepEqual([got.status, got.amended], ["published", true]);
	});

	it("families see only their own children; another family's card, a student's own card, and unknown ids are indistinguishably not found", async () => {
		await gen(); await publishAll();
		const a = await card("a"), b = await card("b");
		const g2 = guardian("g2");
		assert.ok(await run(() => t.get.execute(b.id, g2)));
		await assert.rejects(run(() => t.get.execute(a.id, g2)), (e: any) => e.statusCode === 404 && /Report card not found/.test(e.message));
		await assert.rejects(run(() => t.history.execute(a.id, g2)), (e: any) => e.statusCode === 404 && /Report card not found/.test(e.message));
		await assert.rejects(run(() => t.get.execute("ghost", g2)), (e: any) => e.statusCode === 404 && /Report card not found/.test(e.message));
		await assert.rejects(run(() => t.history.execute("ghost", g2)), (e: any) => e.statusCode === 404 && /Report card not found/.test(e.message));
		assert.deepEqual((await listFor(g2)).data.map((r: any) => r.student.id), ["b"]);
		assert.deepEqual((await listFor(family())).data.map((r: any) => r.student.id), ["a"]);
		const student = access({ persona: "STUDENT", me: "a", can: ["report_cards.view"], scopes: { "report_cards.view": "OWN" } });
		assert.ok(await run(() => t.history.execute(a.id, student)));
		await assert.rejects(run(() => t.get.execute(b.id, student)), /not found/i);
		const noLink = guardian("g-unlinked");
		assert.deepEqual((await listFor(noLink)).data, []);
		await assert.rejects(run(() => t.get.execute(a.id, noLink)), /not found/i);
		const filtered = await run(() => t.list.execute({ termId: "term1", studentId: "b", page: 1, limit: 50 } as any, family()));
		assert.deepEqual(filtered.data, [], "a studentId supplied by the client cannot widen what the guardian is linked to");
	});

	it("branch scope applies to history and direct reads: a staff member of another branch gets not found, the class's own branch is served", async () => {
		await gen(); await publishAll();
		const a = await card("a");
		const staff = (branches: string[]) => access({ can: ["report_cards.view"], scopes: { "report_cards.view": "BRANCH" }, branches });
		const branchId = await run(() => db().class.findUnique({ where: { id: "c1" }, select: { branchId: true } })).then((c: any) => c.branchId);
		assert.ok(await run(() => t.history.execute(a.id, staff([branchId]))));
		assert.ok(await run(() => t.get.execute(a.id, staff([branchId]))));
		await assert.rejects(run(() => t.history.execute(a.id, staff(["other-branch"]))), /not found/i);
		await assert.rejects(run(() => t.get.execute(a.id, staff(["other-branch"]))), /not found/i);
		assert.deepEqual((await listFor(staff(["other-branch"]))).data, []);
	});

	it("another school cannot read these cards, their history or their listing", async () => {
		await gen(); await publishAll();
		const a = await card("a");
		const other = await createTestSchool(); schools.push(other);
		await seedSchool(other);
		const ot = wire();
		await assert.rejects(other.run(() => ot.get.execute(a.id, family())), /not found/i);
		await assert.rejects(other.run(() => ot.history.execute(a.id, family())), /not found/i);
		await assert.rejects(other.run(() => ot.history.execute(a.id, admin())), /not found/i);
		assert.deepEqual((await other.run(() => ot.list.execute({ termId: "term1", page: 1, limit: 50 } as any, family()))).data, []);
	});

	it("staff reads keep their shape: stale flag, abilities, unpublishReason and the legacy status; history is available to staff too", async () => {
		await gen(); await publishAll();
		const a = await card("a");
		const staff: any = await run(() => t.get.execute(a.id, admin()));
		assert.ok("stale" in staff && "unpublishReason" in staff && "staleReason" in staff);
		assert.equal(staff.status, "published"); assert.equal(staff.can.unpublish, true);
		const row = (await listFor(admin())).data.find((r: any) => r.id === a.id);
		assert.ok("stale" in row && !("amended" in row));
		await run(() => t.unpublish.execute({ ids: [a.id], reason: "Staff only" }, "sch", admin(), { userId: "w" }, LATER));
		const afterWithdraw: any = await run(() => t.get.execute(a.id, admin()));
		assert.equal(afterWithdraw.status, "draft"); assert.equal(afterWithdraw.unpublishReason, "Staff only");
	});
});
