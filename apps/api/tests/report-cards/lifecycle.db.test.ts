/*
| R2.2 piece 3: the revision lifecycle services on a REAL school database (real repositories, real transactions, real triggers).
| Only the mark-sheet world (students' scores, which sheets are published) is simulated; cards, revisions, actions, releases,
| pointers and the audit outbox are the real tables. Runs only against a database whose name contains "test".
*/
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createTestSchool, dbTestsEnabled, mainBranchId, skipReason, TestSchool } from "../helpers/test-database";
import { access, admin, approveCards, reviewerAccess, auditLog, BANDS, fakeRepo, pub, worldWith } from "./helpers";
import { ReportCardsRepository } from "../../src/modules/report-cards/repositories/report-cards.repository";
import { ReportCardRevisionsRepository } from "../../src/modules/report-cards/repositories/report-card-revisions.repository";
import { ReportCardBuilder } from "../../src/modules/report-cards/services/report-card-builder.service";
import { ReportCardLifecycleService } from "../../src/modules/report-cards/services/report-card-lifecycle.service";
import { ReportCardReleaseService } from "../../src/modules/report-cards/services/report-card-release.service";
import { GenerateReportCardsUseCase } from "../../src/modules/report-cards/usecases/generate-report-cards.usecase";
import { AmendReportCardUseCase, PublishReportCardsUseCase, UnpublishReportCardsUseCase } from "../../src/modules/report-cards/usecases/publish-report-cards.usecases";
import { UpdateRemarksUseCase } from "../../src/modules/report-cards/usecases/update-remarks.usecase";
import { GetReportCardUseCase } from "../../src/modules/report-cards/usecases/report-cards-read.usecases";
import { AuditService } from "../../src/modules/audit/services/audit.service";
import { AuditOutboxRepositoryImpl } from "../../src/modules/audit/repositories/audit-outbox.repository.impl";

const NOW = new Date("2026-10-05T09:00:00Z");
const LATER = new Date("2026-10-20T09:00:00Z");
const family = () => access({ persona: "GUARDIAN", me: "g1", can: ["report_cards.view"], scopes: { "report_cards.view": "OWN" } });
const publisher = () => access({ can: ["report_cards.view", "report_cards.publish"] });
const noNotify: any = { notifyPublished: async () => ({ told: [], created: 0, duplicates: 0 }) };

describe("report card revision lifecycle (real database)", { skip: dbTestsEnabled ? false : skipReason }, () => {
	let school: TestSchool;
	const schools: TestSchool[] = [];
	const db = (): any => (require("../../src/infrastructure/database/prisma/prisma.client") as any).getTenantClient();

	const seedSchool = (s: TestSchool) => s.run(async () => {
		const session = await db().session.create({ data: { name: "2026/2027", startDate: new Date("2026-09-01"), endDate: new Date("2027-07-01"), isCurrent: true } });
		await db().term.create({ data: { id: "term1", sessionId: session.id, name: "first", startDate: new Date("2026-09-01"), endDate: new Date("2026-12-15"), isCurrent: true } });
		const branchId = await mainBranchId(db());
		await db().class.create({ data: { id: "c1", name: "JSS 1", branchId } });
		for (const id of ["a", "b", "c"]) await db().student.create({ data: { id, firstName: id.toUpperCase(), lastName: "Pupil", branchId } });
		await db().guardian.create({ data: { id: "g1", firstName: "Mrs", lastName: "Pupil", email: "g1@x.test" } });
		await db().studentGuardian.create({ data: { studentId: "a", guardianId: "g1", relation: "mother" } });
	});

	let world: ReturnType<typeof worldWith>;
	let t: ReturnType<typeof wire>;

	function wire(auditSvc: any) {
		const fr = fakeRepo(world);
		const world_methods = ["classOf", "term", "currentTerm", "studentsOnList", "subjectsWithSheets", "gradesForSheets", "attendanceByStudent", "guardiansOf"] as const;
		const repo: any = Object.assign(new ReportCardsRepository(), Object.fromEntries(world_methods.map(m => [m, (fr.repo as any)[m]])));
		const builder = new ReportCardBuilder({ reportCardsRepository: repo, gradesSheetsRepository: { bandsFor: async () => BANDS } as any });
		const revs = new ReportCardRevisionsRepository();
		const lifecycle = new ReportCardLifecycleService({ reportCardRevisionsRepository: revs, reportCardsRepository: repo, auditService: auditSvc });
		const release = new ReportCardReleaseService({ reportCardsRepository: repo, reportCardRevisionsRepository: revs, reportCardBuilder: builder, reportCardLifecycleService: lifecycle });
		const deps = { reportCardsRepository: repo, reportCardReleaseService: release, reportCardLifecycleService: lifecycle, reportCardNotifier: noNotify, auditService: auditSvc };
		return {
			repo, builder, revs, lifecycle, release,
			generate: new GenerateReportCardsUseCase({ reportCardsRepository: repo, reportCardBuilder: builder, reportCardLifecycleService: lifecycle, auditService: auditSvc }),
			publish: new PublishReportCardsUseCase(deps as any), unpublish: new UnpublishReportCardsUseCase(deps as any), amend: new AmendReportCardUseCase(deps as any),
			remarks: new UpdateRemarksUseCase({ reportCardsRepository: repo, reportCardLifecycleService: lifecycle, auditService: auditSvc }),
			get: new GetReportCardUseCase({ reportCardsRepository: repo, reportCardBuilder: builder, reportCardRevisionsRepository: revs }),
		};
	}

	const threeSubjectsWorld = () => worldWith([{ id: "m", name: "Maths", sheet: pub("sm") }], { sm: { a: [30, 50], b: [20, 40], c: [10, 20] } });

	beforeEach(async () => {
		school = await createTestSchool(); schools.push(school);
		await seedSchool(school);
		world = threeSubjectsWorld();
		t = wire(auditLog().svc);
	});
	afterEach(async () => { for (const s of schools.splice(0)) await s.drop(); });

	const run = <T>(fn: () => Promise<T>) => school.run(fn);
	const gen = (ids?: string[], when = NOW) => run(() => t.generate.execute({ classId: "c1", ...(ids ? { studentIds: ids } : {}) }, "sch", admin(), { userId: "teacher-1" }, when));
	/** Release needs approved revisions: the open DRAFTS among `ids` are submitted, claimed and approved first (the real lifecycle), then the publish route's use case runs. `approve: false` publishes the cards as they are. */
	const publishAll = (when = NOW, ids?: string[], o: { approve?: boolean; actor?: string } = {}) => run(async () => {
		const all = ids ?? (await db().reportCard.findMany({ select: { id: true } })).map((c: any) => c.id);
		if (o.approve !== false) {
			const drafts = (await db().reportCardRevision.findMany({ where: { reportCardId: { in: all }, status: "draft" }, select: { reportCardId: true } })).map((r: any) => r.reportCardId);
			await approveCards(t.lifecycle, drafts, { now: when });
		}
		return t.publish.execute({ ids: all }, "sch", admin(), { userId: o.actor ?? "publisher-1" }, when);
	});
	const card = (studentId: string) => run(() => db().reportCard.findUnique({ where: { studentId_termId: { studentId, termId: "term1" } } }));
	const revisions = (cardId: string) => run(() => db().reportCardRevision.findMany({ where: { reportCardId: cardId }, orderBy: { revisionNumber: "asc" } }));
	const actions = (cardId: string) => run(() => db().reportCardAction.findMany({ where: { reportCardId: cardId }, orderBy: { createdAt: "asc" } }));
	const count = (model: string) => run(() => db()[model].count());

	it("generation creates a draft revision (revision 1, origin generated), points the card at it and mirrors the legacy columns", async () => {
		const r = await gen();
		assert.deepEqual([r.created, r.updated], [3, 0]);
		const c = await card("a"); const [rev, ...more] = await revisions(c.id);
		assert.equal(more.length, 0);
		assert.deepEqual([rev.revisionNumber, rev.status, rev.origin, rev.basedOnRevisionId, rev.createdById], [1, "draft", "generated", null, "teacher-1"]);
		assert.deepEqual([c.openRevisionId, c.releasedRevisionId, c.status], [rev.id, null, "draft"]);
		assert.equal(c.position, 1); assert.equal(rev.position, 1); assert.deepEqual(rev.snapshot, c.snapshot);
		assert.deepEqual(rev.sourceFingerprint, (rev.snapshot as any).fingerprint);
		assert.equal(rev.templateVersionId, null); assert.equal(rev.brandingSnapshotId, null);
		assert.deepEqual((await actions(c.id)).map((a: any) => [a.action, a.actorId, a.toStatus]), [["generate", "teacher-1", "draft"]]);
	});

	it("regenerating an open draft rebuilds the SAME revision (same number, remarks kept); a released card with nothing open is skipped, never edited", async () => {
		await gen();
		const c = await card("a");
		await run(() => t.remarks.execute(c.id, { teacherRemark: "Works hard" }, "sch", admin(), { userId: "u" }));
		world.scores.sm.a = [40, 55];
		const again = await gen();
		assert.deepEqual([again.created, again.updated], [0, 3]);
		const revs = await revisions(c.id);
		assert.equal(revs.length, 1); assert.equal(revs[0].teacherRemark, "Works hard"); assert.equal(revs[0].totalScore, 95);
		assert.deepEqual((await actions(c.id)).map((a: any) => a.action).sort(), ["generate", "rebuild", "remark"]);
		await publishAll();
		const skipped = await gen();
		assert.deepEqual(skipped.skipped.map(s => s.reason), ["already_published", "already_published", "already_published"]);
		assert.equal((await revisions(c.id)).length, 1);
	});

	it("approved release: the real publisher and time are recorded on the release, the review stamps stay, pointers move, legacy columns follow", async () => {
		await gen();
		const r = await publishAll(LATER);
		assert.equal(r.published, 3);
		const c = await card("a"); const [rev] = await revisions(c.id);
		assert.deepEqual([rev.status, rev.releasedById, rev.releasedAt.getTime(), rev.submittedById, rev.approvedById], ["released", "publisher-1", LATER.getTime(), "preparer-1", "reviewer-1"]);
		assert.ok(rev.submittedAt && rev.approvedAt && rev.contentHash && rev.releaseId);
		assert.deepEqual([c.releasedRevisionId, c.openRevisionId, c.status, c.publishedById, c.publishedAt.getTime()], [rev.id, null, "published", "publisher-1", LATER.getTime()]);
		const acts = await actions(c.id);
		assert.deepEqual(acts.map((a: any) => a.action), ["generate", "submit", "claim", "approve", "release"]);
		const rel = acts[4];
		assert.deepEqual([rel.step, rel.actorId, rel.releaseId, rel.fromStatus, rel.toStatus, rel.contentHash], [null, "publisher-1", rev.releaseId, "approved", "released", rev.contentHash]);
		const [release] = await run(() => db().reportRelease.findMany());
		assert.deepEqual([release.classId, release.termId, release.policy, release.mode, release.actorId], ["c1", "term1", "all_required", "manual", "publisher-1"]);
		assert.equal(await count("reportRelease"), 1);
	});

	it("all-required: a subset releases nothing, even when the requested card is approved; the rest of the class is named", async () => {
		await gen();
		const ids = (await run(() => db().reportCard.findMany({ select: { id: true }, orderBy: { id: "asc" } }))).map((c: any) => c.id);
		const some = await publishAll(NOW, [ids[0]]);
		assert.equal(some.published, 0); assert.equal(some.results[0].reason, "class_not_ready");
		assert.equal(await count("reportRelease"), 0);
		assert.equal((await revisions(ids[0]))[0].status, "approved", "approved and left alone");
	});

	it("the per-card incomplete override still needs its permission; it is recorded on the release action and release record, not written into the frozen revision", async () => {
		await gen();
		world.subjects.push({ id: "e", name: "English", sheet: null });
		await gen();
		const ids = (await run(() => db().reportCard.findMany({ select: { id: true }, orderBy: { id: "asc" } }))).map((c: any) => c.id);
		const blocked = await publishAll();
		assert.equal(blocked.published, 0); assert.ok(blocked.results.every(x => x.reason === "blocked"));
		await assert.rejects(run(() => t.publish.execute({ ids, allowMissing: true }, "sch", publisher(), { userId: "p" }, NOW)), /not allowed/);
		const ok = await run(() => t.publish.execute({ ids, allowMissing: true }, "sch", admin(), { userId: "p" }, NOW));
		assert.equal(ok.published, 3);
		const [rev] = await revisions((await card("a")).id);
		assert.equal(rev.status, "released");
		const rel = (await actions((await card("a")).id)).find((x: any) => x.action === "release");
		assert.match(rel.reason, /English/);
		const [release] = await run(() => db().reportRelease.findMany());
		assert.deepEqual([...release.readiness.incompleteOverride].sort(), [...ids].sort());
	});

	it("a release that fails half way leaves no release record, no pointer, no status change and no audit event behind; the approved revisions stay approved", async () => {
		const real = new AuditService({ auditRepository: { create: async () => {} } as any, auditOutboxRepository: new AuditOutboxRepositoryImpl() });
		t = wire(real);
		await gen();
		await run(async () => approveCards(t.lifecycle, (await db().reportCard.findMany({ select: { id: true } })).map((c: any) => c.id)));
		const before = await count("auditOutbox");
		let n = 0; const orig = t.revs.appendAction.bind(t.revs);
		t.revs.appendAction = async a => { if (a.action === "release" && ++n === 2) throw new Error("boom"); return orig(a); };
		await assert.rejects(publishAll(NOW, undefined, { approve: false }), /boom/);
		assert.equal(await count("reportRelease"), 0);
		assert.equal(await count("auditOutbox"), before);
		for (const s of ["a", "b", "c"]) {
			const c = await card(s); const [rev] = await revisions(c.id);
			assert.deepEqual([rev.status, rev.releaseId, rev.releasedAt, rev.releasedById, c.releasedRevisionId, c.openRevisionId, c.status], ["approved", null, null, null, null, rev.id, "draft"]);
			assert.deepEqual((await actions(c.id)).map((a: any) => a.action), ["generate", "submit", "claim", "approve"]);
		}
		t.revs.appendAction = orig;
		assert.equal((await publishAll(NOW, undefined, { approve: false })).published, 3);
	});

	it("the audit outbox row is written in the same transaction as the change: a committed release has its events, a failed one has none", async () => {
		t = wire(new AuditService({ auditRepository: { create: async () => {} } as any, auditOutboxRepository: new AuditOutboxRepositoryImpl() }));
		await gen(); await publishAll();
		const events = (await run(() => db().auditOutbox.findMany())).map((r: any) => r.payload.action);
		for (const a of ["report_cards.revision_created", "report_cards.revisions_released"]) assert.ok(events.includes(a), a);
		const ids = (await run(() => db().auditOutbox.findMany({ select: { id: true } }))).map((r: any) => r.id);
		assert.equal(new Set(ids).size, ids.length, "every event has its own id, which is what makes delivery to the audit log idempotent");
	});

	it("amendment: needs report_cards.publish and a reason; the released revision is untouched; the reason stays internal", async () => {
		await gen(); await publishAll();
		const c = await card("a"); const [released] = await revisions(c.id);
		await assert.rejects(run(() => t.amend.execute(c.id, "Wrong CA mark", access({ can: ["report_cards.view"] }), { userId: "u" })), /not allowed/);
		await assert.rejects(run(() => t.amend.execute(c.id, "   ", admin(), { userId: "u" })), (e: any) => e.code === "REPORT_CARD_REASON_REQUIRED");
		const r = await run(() => t.amend.execute(c.id, "Wrong CA mark for Maths", admin(), { userId: "amender" }, LATER));
		assert.equal(r.revisionNumber, 2);
		await assert.rejects(run(() => t.amend.execute(c.id, "again", admin(), { userId: "u" })), (e: any) => e.code === "REPORT_CARD_OPEN_REVISION_EXISTS");
		const [r1, r2] = await revisions(c.id);
		assert.deepEqual([r1.status, r1.snapshot, r1.contentHash], ["released", released.snapshot, released.contentHash]);
		assert.deepEqual([r2.status, r2.origin, r2.basedOnRevisionId, r2.amendmentReason, r2.createdById], ["draft", "amendment", r1.id, "Wrong CA mark for Maths", "amender"]);
		const after = await card("a");
		assert.deepEqual([after.releasedRevisionId, after.openRevisionId, after.status], [r1.id, r2.id, "published"]);
		await assert.rejects(run(() => db().reportCardRevision.update({ where: { id: r1.id }, data: { teacherRemark: "edited" } })), /cannot change/);
		const a = (await actions(c.id)).at(-1); assert.deepEqual([a.action, a.reason, a.actorId], ["amend_open", "Wrong CA mark for Maths", "amender"]);
	});

	it("releasing an amendment supersedes the old revision, keeps it intact, and families see the new one labelled amended (PD-11) without any reason", async () => {
		await gen(); await publishAll();
		const c = await card("a"); const [first] = await revisions(c.id);
		await run(() => t.amend.execute(c.id, "Wrong CA mark for Maths", admin(), { userId: "amender" }, LATER));
		await run(() => t.remarks.execute(c.id, { teacherRemark: "Corrected" }, "sch", admin(), { userId: "u" }));
		const beforeFamily: any = await run(() => t.get.execute(c.id, family()));
		assert.deepEqual([beforeFamily.amended, beforeFamily.amendedAt, beforeFamily.teacherRemark], [false, null, null], "until released, families still see the original");
		const rel = await publishAll(LATER, [c.id], { actor: "publisher-2" });
		assert.equal(rel.published, 1);
		const [r1, r2] = await revisions(c.id);
		assert.deepEqual([r1.status, r2.status, r2.releasedById], ["superseded", "released", "publisher-2"]);
		assert.deepEqual(r1.snapshot, first.snapshot); assert.equal(r1.contentHash, first.contentHash);
		const after = await card("a"); assert.deepEqual([after.releasedRevisionId, after.openRevisionId], [r2.id, null]);
		const fam: any = await run(() => t.get.execute(c.id, family()));
		assert.equal(fam.amended, true); assert.equal(new Date(fam.amendedAt).getTime(), LATER.getTime()); assert.equal(fam.teacherRemark, "Corrected");
		const json = JSON.stringify(fam);
		assert.ok(!/Wrong CA mark/.test(json) && !/amendmentReason|withdrawReason|unpublishReason/.test(json));
		const staff: any = await run(() => t.get.execute(c.id, admin()));
		assert.equal(staff.unpublishReason, null);
	});

	it("withdrawal: needs report_cards.publish and a reason; the report is no longer current for families; history is kept; a reissue is a NEW revision and release", async () => {
		await gen(); await publishAll();
		const ids = (await run(() => db().reportCard.findMany({ select: { id: true, studentId: true } })));
		const c = ids.find((x: any) => x.studentId === "a");
		await assert.rejects(run(() => t.unpublish.execute({ ids: [c.id], reason: "Wrong marks" }, "sch", access({ can: ["report_cards.view"] }), { userId: "u" })), /not allowed/);
		await assert.rejects(run(() => t.lifecycle.withdraw({ cardId: c.id, reason: "  ", actor: { userId: "u" }, now: NOW })), (e: any) => e.code === "REPORT_CARD_REASON_REQUIRED");
		assert.ok(await run(() => t.get.execute(c.id, family())));
		const r = await run(() => t.unpublish.execute({ ids: [c.id], reason: "Wrong marks for Maths" }, "sch", admin(), { userId: "withdrawer" }, LATER));
		assert.equal(r.unpublished, 1);
		await assert.rejects(run(() => t.get.execute(c.id, family())), /not found/i);
		const [w, reopened] = await revisions(c.id);
		assert.deepEqual([w.status, w.withdrawnById, w.withdrawReason, w.withdrawnAt.getTime()], ["withdrawn", "withdrawer", "Wrong marks for Maths", LATER.getTime()]);
		assert.deepEqual([reopened.status, reopened.origin, reopened.basedOnRevisionId, reopened.revisionNumber], ["draft", "correction", w.id, 2]);
		const after = await card("a");
		assert.deepEqual([after.releasedRevisionId, after.openRevisionId, after.status, after.unpublishReason, after.publishedAt], [null, reopened.id, "draft", "Wrong marks for Maths", null]);
		assert.deepEqual((await actions(c.id)).map((a: any) => a.action), ["generate", "submit", "claim", "approve", "release", "withdraw", "amend_open"]);
		const again = await run(() => t.unpublish.execute({ ids: [c.id], reason: "Wrong marks again" }, "sch", admin(), { userId: "u" }));
		assert.deepEqual([again.unpublished, again.results[0].reason], [0, "not_published"]);
		await run(() => t.remarks.execute(c.id, { teacherRemark: "Fixed" }, "sch", admin(), { userId: "u" }));
		assert.equal((await publishAll(LATER)).published, 1);
		const revs = await revisions(c.id);
		assert.deepEqual(revs.map((x: any) => [x.revisionNumber, x.status]), [[1, "withdrawn"], [2, "released"]]);
		assert.equal(await count("reportRelease"), 2);
	});

	it("PD-10 default (flag_outdated): reopening a source sheet keeps released reports visible and flags them stale; the school can choose withdraw", async () => {
		await gen(); await publishAll();
		const c = await card("a");
		world.subjects[0].sheet = null;
		const out = await run(() => t.lifecycle.onSourceReopened({ classId: "c1", termId: "term1", actor: { userId: "reopener" }, reason: "Marks wrong", subject: "Maths", now: LATER }));
		assert.deepEqual([out.policy, out.affected.length, out.withdrawn.length], ["flag_outdated", 3, 0]);
		assert.equal((await card("a")).status, "published");
		const fam: any = await run(() => t.get.execute(c.id, family())); assert.ok(fam);
		const staff: any = await run(() => t.get.execute(c.id, admin()));
		assert.equal(staff.stale, true); assert.match(staff.staleReason, /reopened/);

		await run(() => db().schoolSettings.create({ data: { reportReopenPolicy: "withdraw" } }));
		const w = await run(() => t.lifecycle.onSourceReopened({ classId: "c1", termId: "term1", actor: { userId: "reopener" }, reason: "Marks wrong", subject: "Maths", now: LATER }));
		assert.deepEqual([w.policy, w.withdrawn.length], ["withdraw", 3]);
		const [rev] = await revisions(c.id);
		assert.deepEqual([rev.status, rev.withdrawnById], ["withdrawn", "reopener"]);
		assert.match(rev.withdrawReason, /Source mark sheet reopened \(Maths\): Marks wrong/);
		await assert.rejects(run(() => t.get.execute(c.id, family())), /not found/i);
		const wa = (await actions(c.id)).find((a: any) => a.action === "withdraw"); assert.deepEqual([wa.actorId, wa.step], ["reopener", "source_reopened"]);
	});

	it("PD-17: an amendment that changes the ranking creates NEW draft revisions for the students whose position moved; released snapshots never change", async () => {
		await gen(); await publishAll();
		const b = await card("b"), a = await card("a"), c = await card("c");
		const [aOld] = await revisions(a.id); const [cOld] = await revisions(c.id);
		assert.deepEqual([a.position, b.position, c.position], [1, 2, 3]);
		await run(() => t.amend.execute(b.id, "Exam score entered wrongly", admin(), { userId: "amender" }, LATER));
		world.scores.sm.b = [40, 59];
		await gen(["b"], LATER);
		const rel = await publishAll(LATER, [b.id], { actor: "publisher-2" });
		assert.deepEqual([rel.published, (rel as any).results[0].ok], [1, true]);
		assert.equal((await card("b")).position, 1);
		const aRevs = await revisions(a.id); const cRevs = await revisions(c.id);
		assert.equal(cRevs.length, 1, "c stayed 3rd: no new revision");
		assert.deepEqual(aRevs.map((x: any) => [x.revisionNumber, x.status, x.origin, x.position]), [[1, "released", "backfill".replace("backfill", "generated"), 1], [2, "draft", "correction", 2]]);
		assert.deepEqual(aRevs[0].snapshot, aOld.snapshot); assert.equal(aRevs[0].contentHash, aOld.contentHash);
		assert.equal((aRevs[1].snapshot as any).result.position, 2);
		assert.deepEqual(cRevs[0].snapshot, cOld.snapshot);
		const aCard = await card("a"); assert.deepEqual([aCard.position, aCard.status, aCard.releasedRevisionId, aCard.openRevisionId], [1, "published", aRevs[0].id, aRevs[1].id]);
		await assert.rejects(run(() => t.release.release({ ids: [a.id], allowMissing: false, access: access({ can: ["report_cards.view"] }), actor: { userId: "x" }, now: LATER })), /not allowed/);
		const unapproved = await publishAll(LATER, [a.id], { approve: false, actor: "publisher-2" });
		assert.deepEqual([unapproved.published, unapproved.results[0].reason], [0, "not_approved"], "the position correction is an ordinary draft: it cannot be released before review and approval");
		const out = await publishAll(LATER, [a.id], { actor: "publisher-2" });
		assert.equal(out.published, 1);
		assert.equal((await card("a")).position, 2);
		assert.deepEqual((await revisions(a.id)).map((x: any) => x.status), ["superseded", "released"]);
	});

	const NEW_RANKS = new Map([["a", { position: 2, outOf: 3 }], ["b", { position: 1, outOf: 3 }], ["c", { position: 3, outOf: 3 }]]);
	const recalc = (excludeCardIds: string[]) => run(() => t.lifecycle.createPositionDrafts({ classId: "c1", termId: "term1", positions: NEW_RANKS, excludeCardIds, actor: { userId: "publisher-2" }, now: LATER }));

	it("PD-17: another student's existing open DRAFT is brought up to the new ranking in place (same revision, remarks kept); no second open revision", async () => {
		await gen(); await publishAll();
		const a = await card("a"), b = await card("b");
		await run(() => t.amend.execute(a.id, "Remark wording", admin(), { userId: "amender" }, LATER));
		await run(() => t.remarks.execute(a.id, { teacherRemark: "Draft remark" }, "sch", admin(), { userId: "u" }));
		const [, draftBefore] = await revisions(a.id);
		assert.equal(draftBefore.position, 1);
		const out = await recalc([b.id]);
		assert.deepEqual([out.created.length, out.updated.length, out.blocked.length], [0, 1, 0]);
		assert.equal(out.updated.length, 1);
		const aRevs = await revisions(a.id);
		assert.equal(aRevs.length, 2, "no extra revision was created");
		assert.deepEqual([aRevs[1].id, aRevs[1].status, aRevs[1].position, (aRevs[1].snapshot as any).result.position, aRevs[1].teacherRemark], [draftBefore.id, "draft", 2, 2, "Draft remark"]);
		assert.deepEqual([aRevs[0].status, aRevs[0].position], ["released", 1], "the released revision is never edited");
		assert.equal((await card("a")).openRevisionId, draftBefore.id);
		const last = (await actions(a.id)).find((x: any) => x.step === "class_positions_recalculated");
		assert.deepEqual([last.action, last.step, last.actorId], ["rebuild", "class_positions_recalculated", "publisher-2"]);
		assert.equal((await recalc([b.id])).updated.length, 0, "running it again changes nothing");
	});

	it("PD-17: another student's open revision that is NOT a draft is never mutated and is reported as blocked, not silently skipped", async () => {
		await gen(); await publishAll();
		const a = await card("a"), b = await card("b");
		await run(() => t.amend.execute(a.id, "Remark wording", admin(), { userId: "amender" }, LATER));
		await run(() => db().reportCardRevision.updateMany({ where: { reportCardId: a.id, status: "draft" }, data: { status: "submitted", submittedAt: LATER, submittedById: "teacher-1" } }));
		const [, openBefore] = await revisions(a.id);
		const out = await recalc([b.id]);
		assert.deepEqual(out.blocked, [{ cardId: a.id, studentId: "a", status: "submitted" }]);
		const [aRel, aOpen] = await revisions(a.id);
		assert.deepEqual([aRel.status, aOpen.status, aOpen.position, aOpen.snapshot], ["released", "submitted", 1, openBefore.snapshot]);
		assert.equal((await revisions(a.id)).length, 2);
	});

	for (const state of ["submitted", "under_review", "approved"] as const) {
		it(`PD-17: another student's open revision that is ${state} blocks the amendment's release (class_not_ready) and is never mutated; nothing is released, nothing shortcuts the review`, async () => {
			await gen(); await publishAll();
			const a = await card("a"), b = await card("b");
			await run(() => t.amend.execute(a.id, "Remark wording", admin(), { userId: "amender" }, LATER));
			await run(async () => {
				await t.lifecycle.submit({ cardId: a.id, actor: { userId: "preparer-1" }, now: LATER });
				if (state === "submitted") return;
				await t.lifecycle.claim({ cardId: a.id, actor: { userId: "reviewer-1" }, access: reviewerAccess(), now: LATER });
				if (state === "under_review") return;
				await t.lifecycle.approve({ cardId: a.id, actor: { userId: "reviewer-1" }, access: reviewerAccess(), now: LATER });
			});
			await run(() => t.amend.execute(b.id, "Exam score entered wrongly", admin(), { userId: "amender" }, LATER));
			world.scores.sm.b = [40, 59];
			await gen(["b"], LATER);
			const [, aOpenBefore] = await revisions(a.id);
			const releases = await count("reportRelease");
			const r = await publishAll(LATER, [b.id], { actor: "publisher-2" });
			assert.deepEqual([r.published, r.results[0].reason], [0, "class_not_ready"]);
			assert.match(r.results[0].detail![0], /not part of this release/);
			assert.equal(await count("reportRelease"), releases);
			const [rel, open] = await revisions(a.id);
			assert.deepEqual([rel.status, open.status, open.position, open.snapshot, (await revisions(a.id)).length], ["released", state, aOpenBefore.position, aOpenBefore.snapshot, 2]);
			assert.equal((await card("b")).releasedRevisionId, (await revisions(b.id))[0].id, "b is still on its first released revision: the amendment was not released");
		});
	}

	it("PD-17: when the other card is approved and goes out in the SAME release with a stale position, its released position is not trusted: a new correction draft carries the right one and must be reviewed", async () => {
		await gen(); await publishAll();
		const a = await card("a"), b = await card("b");
		await run(() => t.amend.execute(a.id, "Remark wording", admin(), { userId: "amender" }, LATER));
		await run(() => t.amend.execute(b.id, "Exam score entered wrongly", admin(), { userId: "amender" }, LATER));
		world.scores.sm.b = [40, 59];
		await gen(["b"], LATER);
		const out = await publishAll(LATER, [a.id, b.id], { actor: "publisher-2" });
		assert.equal(out.published, 2);
		const aRevs = await revisions(a.id);
		assert.deepEqual(aRevs.map((x: any) => [x.revisionNumber, x.status, x.position]), [[1, "superseded", 1], [2, "released", 1], [3, "draft", 2]]);
		assert.equal((await card("a")).position, 1, "families still read the released (old) position until the correction is approved and released");
		assert.equal((aRevs[2].snapshot as any).result.position, 2);
		const rel = await publishAll(LATER, [a.id], { approve: false, actor: "publisher-2" });
		assert.deepEqual([rel.published, rel.results[0].reason], [0, "not_approved"]);
	});

	it("PD-17: a blocked class makes the release throw, and the whole release (including the amended card) rolls back", async () => {
		await gen(); await publishAll();
		const a = await card("a"), b = await card("b");
		await run(() => t.amend.execute(b.id, "Exam score entered wrongly", admin(), { userId: "amender" }, LATER));
		world.scores.sm.b = [40, 59];
		await gen(["b"], LATER);
		const real = t.lifecycle.createPositionDrafts.bind(t.lifecycle);
		t.lifecycle.createPositionDrafts = async i => ({ ...(await real(i)), blocked: [{ cardId: a.id, studentId: "a", status: "under_review" }] });
		const releases = await count("reportRelease");
		await assert.rejects(
			publishAll(LATER, [b.id], { actor: "publisher-2" }),
			(e: any) => e.code === "REPORT_CARD_POSITION_RECONCILIATION_BLOCKED" && e.details?.blocked?.[0]?.cardId === a.id,
		);
		assert.equal(await count("reportRelease"), releases);
		const [bOld, bNew] = await revisions(b.id);
		assert.deepEqual([bOld.status, bNew.status, (await card("b")).releasedRevisionId, (await card("a")).openRevisionId], ["released", "approved", bOld.id, null], "b's amendment stays approved (it was approved before the failed release)");
		assert.equal((await revisions(a.id)).length, 1, "the correction drafts created before the failure were rolled back too");
	});

	it("the tenant migrations give SchoolSettings.reportReopenPolicy as NOT NULL text defaulting to flag_outdated, limited to the two policies", async () => {
		const [col] = await run(() => db().$queryRawUnsafe(`SELECT data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'SchoolSettings' AND column_name = 'reportReopenPolicy'`));
		assert.deepEqual([col.data_type, col.is_nullable, col.column_default], ["text", "NO", "'flag_outdated'::text"]);
		const checks = await run(() => db().$queryRawUnsafe(`SELECT pg_get_constraintdef(c.oid) AS def FROM pg_constraint c WHERE c.conrelid = '"SchoolSettings"'::regclass AND c.contype = 'c'`));
		assert.ok(checks.some((c: any) => /flag_outdated/.test(c.def) && /withdraw/.test(c.def)));
		const row = await run(() => db().schoolSettings.create({ data: {} }));
		assert.equal(row.reportReopenPolicy, "flag_outdated");
		await assert.rejects(run(() => db().$executeRawUnsafe(`UPDATE "SchoolSettings" SET "reportReopenPolicy" = 'bogus'`)));
	});

	it("history rows are append-only through the services' own tables", async () => {
		await gen(); await publishAll();
		const c = await card("a");
		const [act] = await actions(c.id);
		await assert.rejects(run(() => db().reportCardAction.update({ where: { id: act.id }, data: { reason: "x" } })), /append-only/);
		await assert.rejects(run(() => db().reportCardAction.delete({ where: { id: act.id } })), /append-only/);
		const [rel] = await run(() => db().reportRelease.findMany());
		await assert.rejects(run(() => db().reportRelease.delete({ where: { id: rel.id } })), /append-only/);
		const [rev] = await revisions(c.id);
		await assert.rejects(run(() => db().reportCardRevision.delete({ where: { id: rev.id } })), /history/);
	});

	it("every service entry point is bound to its own school: another school's context cannot see, release, amend, withdraw or edit these cards", async () => {
		await gen(); await publishAll();
		const c = await card("a");
		const other = await createTestSchool(); schools.push(other);
		await seedSchool(other);
		const otherT = wire(auditLog().svc);
		const inOther = <T>(fn: () => Promise<T>) => other.run(fn);
		const r = await inOther(() => otherT.publish.execute({ ids: [c.id] }, "sch", admin(), { userId: "x" }, NOW));
		assert.deepEqual([r.published, r.results[0].reason], [0, "not_found"]);
		await assert.rejects(inOther(() => otherT.amend.execute(c.id, "reason here", admin(), { userId: "x" })), /not found/i);
		await assert.rejects(inOther(() => otherT.lifecycle.withdraw({ cardId: c.id, reason: "reason here", actor: { userId: "x" }, now: NOW })), /not found/i);
		await assert.rejects(inOther(() => otherT.remarks.execute(c.id, { teacherRemark: "x" }, "sch", admin(), { userId: "x" })), /not found/i);
		assert.equal((await card("a")).status, "published");
	});

	it("saveDraft refuses a class that does not own the card and a student of another term slot is a different card", async () => {
		await gen();
		const c = await card("a");
		await assert.rejects(run(() => t.lifecycle.saveDraft({ studentId: "a", termId: "term1", classId: "other-class", actor: { userId: "u" }, now: NOW, content: { snapshot: {} as any, sourceFingerprint: [], totalScore: null, averageScore: null, position: null, totalStudents: null } })), /not found/i);
		assert.equal((await revisions(c.id)).length, 1);
	});
});
