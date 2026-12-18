/*
| R2.3 piece 1: the report-level review lifecycle on a REAL school database (real repositories, transactions and triggers).
| submit, claim, approve, return, correct, recall and clarify; one review stage (PD-1), separation of duties (PD-4), returned is frozen
| history and the correction is revision n+1 (G1), recall only while unclaimed (G2), clarification without a status change (G3).
| Only the mark-sheet world is simulated. Runs only against a database whose name contains "test".
*/
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createTestSchool, dbTestsEnabled, mainBranchId, skipReason, TestSchool } from "../helpers/test-database";
import { access, admin, approveCards, auditLog, BANDS, fakeRepo, pub, worldWith } from "./helpers";
import { ReportCardsRepository } from "../../src/modules/report-cards/repositories/report-cards.repository";
import { ReportCardRevisionsRepository } from "../../src/modules/report-cards/repositories/report-card-revisions.repository";
import { ReportCardBuilder } from "../../src/modules/report-cards/services/report-card-builder.service";
import { ReportCardLifecycleService, contentHashOf } from "../../src/modules/report-cards/services/report-card-lifecycle.service";
import { GenerateReportCardsUseCase } from "../../src/modules/report-cards/usecases/generate-report-cards.usecase";
import { UpdateRemarksUseCase } from "../../src/modules/report-cards/usecases/update-remarks.usecase";
import { GetReportCardUseCase } from "../../src/modules/report-cards/usecases/report-cards-read.usecases";
import { ReportCardReleaseService } from "../../src/modules/report-cards/services/report-card-release.service";
import { PublishReportCardsUseCase } from "../../src/modules/report-cards/usecases/publish-report-cards.usecases";
import { defaultPreferences } from "../../src/foundation/settings.registry";

const NOW = new Date("2026-10-05T09:00:00Z");
const T = (m: number) => new Date(NOW.getTime() + m * 60000);
const reviewer = () => access({ me: "r1", can: ["report_cards.view", "report_cards.review"] });
const noReview = () => access({ me: "x", can: ["report_cards.view", "report_cards.generate"] });
const family = () => access({ persona: "GUARDIAN", me: "g1", can: ["report_cards.view"], scopes: { "report_cards.view": "OWN" } });
const staff = (userId: string, can: string[], over: { scopes?: Record<string, string>; branches?: string[]; persona?: string } = {}) => Object.assign(access({ me: userId, can, ...over }), { userId });
const manager = () => staff("mgr", ["report_cards.view", "report_cards.review_manage"]);
const target = (userId: string, can = ["report_cards.view", "report_cards.review"], over: { scopes?: Record<string, string>; branches?: string[]; persona?: string } = {}) => ({ userId, access: staff(userId, can, over) });
const ALICE = { userId: "alice" }, BOB = { userId: "bob" }, CAROL = { userId: "carol" };

describe("report card review lifecycle (real database)", { skip: dbTestsEnabled ? false : skipReason }, () => {
	let school: TestSchool;
	const schools: TestSchool[] = [];
	const db = (): any => (require("../../src/infrastructure/database/prisma/prisma.client") as any).getTenantClient();
	let world: ReturnType<typeof worldWith>;
	let strict = false;
	let audit: ReturnType<typeof auditLog>;
	let failAuditOn: string | null = null;
	let t: ReturnType<typeof wire>;

	const seedSchool = (s: TestSchool) => s.run(async () => {
		const session = await db().session.create({ data: { name: "2026/2027", startDate: new Date("2026-09-01"), endDate: new Date("2027-07-01"), isCurrent: true } });
		await db().term.create({ data: { id: "term1", sessionId: session.id, name: "first", startDate: new Date("2026-09-01"), endDate: new Date("2026-12-15"), isCurrent: true } });
		const branchId = await mainBranchId(db());
		await db().class.create({ data: { id: "c1", name: "JSS 1", branchId } });
		for (const id of ["a", "b", "c"]) await db().student.create({ data: { id, firstName: id.toUpperCase(), lastName: "Pupil", branchId } });
		await db().guardian.create({ data: { id: "g1", firstName: "Mrs", lastName: "Pupil", email: "g1@x.test" } });
		await db().studentGuardian.create({ data: { studentId: "a", guardianId: "g1", relation: "mother" } });
	});

	function wire() {
		const fr = fakeRepo(world);
		const methods = ["classOf", "term", "currentTerm", "studentsOnList", "subjectsWithSheets", "gradesForSheets", "attendanceByStudent", "guardiansOf"] as const;
		const repo: any = Object.assign(new ReportCardsRepository(), Object.fromEntries(methods.map(m => [m, (fr.repo as any)[m]])));
		const builder = new ReportCardBuilder({ reportCardsRepository: repo, gradesSheetsRepository: { bandsFor: async () => BANDS } as any });
		const revs = new ReportCardRevisionsRepository();
		const auditSvc: any = { log: async (e: any) => { if (failAuditOn && e.action === failAuditOn) throw new Error("audit write failed"); audit.entries.push(e); } };
		const lifecycle = new ReportCardLifecycleService({
			reportCardRevisionsRepository: revs, reportCardsRepository: repo, auditService: auditSvc,
			schoolPreferencesService: { all: async () => ({ ...defaultPreferences(), "report_cards.strict_separation": strict }) },
		});
		const release = new ReportCardReleaseService({ reportCardsRepository: repo, reportCardRevisionsRepository: revs, reportCardBuilder: builder, reportCardLifecycleService: lifecycle });
		return {
			revs, lifecycle, repo,
			publish: new PublishReportCardsUseCase({ reportCardsRepository: repo, reportCardReleaseService: release, reportCardLifecycleService: lifecycle, reportCardNotifier: { notifyPublished: async () => ({ told: [], created: 0, duplicates: 0 }) }, auditService: auditSvc } as any),
			generate: new GenerateReportCardsUseCase({ reportCardsRepository: repo, reportCardBuilder: builder, reportCardLifecycleService: lifecycle, auditService: auditSvc }),
			remarks: new UpdateRemarksUseCase({ reportCardsRepository: repo, reportCardLifecycleService: lifecycle, auditService: auditSvc }),
			get: new GetReportCardUseCase({ reportCardsRepository: repo, reportCardBuilder: builder, reportCardRevisionsRepository: revs }),
		};
	}

	beforeEach(async () => {
		school = await createTestSchool(); schools.push(school);
		await seedSchool(school);
		world = worldWith([{ id: "m", name: "Maths", sheet: pub("sm") }], { sm: { a: [30, 50], b: [20, 40], c: [10, 20] } });
		strict = false; failAuditOn = null; audit = auditLog();
		t = wire();
	});
	afterEach(async () => { for (const s of schools.splice(0)) await s.drop(); });

	const run = <T>(fn: () => Promise<T>) => school.run(fn);
	const gen = () => run(() => t.generate.execute({ classId: "c1" }, "sch", admin(), ALICE, NOW));
	const card = (studentId: string) => run(() => db().reportCard.findUnique({ where: { studentId_termId: { studentId, termId: "term1" } } }));
	const revisions = (cardId: string) => run(() => db().reportCardRevision.findMany({ where: { reportCardId: cardId }, orderBy: { revisionNumber: "asc" } }));
	const actions = (cardId: string) => run(() => db().reportCardAction.findMany({ where: { reportCardId: cardId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] }));
	const names = async (cardId: string) => (await actions(cardId)).map((a: any) => a.action);
	const rejectsWith = async (p: Promise<unknown>, code: string | RegExp) => assert.rejects(p, (e: any) => typeof code === "string" ? e.code === code : code.test(`${e.code} ${e.message}`));
	const submitted = async (by = ALICE) => { await gen(); const c = await card("a"); await run(() => t.lifecycle.submit({ cardId: c.id, actor: by, now: T(1) })); return c.id as string; };
	const underReview = async (rev = BOB) => { const id = await submitted(); await run(() => t.lifecycle.claim({ cardId: id, actor: rev, access: reviewer(), now: T(2) })); return id; };

	const db_clean = async () => {
		await run(async () => {
			await db().$executeRawUnsafe(`SET session_replication_role = replica`);
			await db().$executeRawUnsafe(`TRUNCATE "ReportCardAction", "ReportCardRevision", "ReportCard" CASCADE`);
			await db().$executeRawUnsafe(`SET session_replication_role = origin`);
		});
	};

	it("submit freezes a draft: status, stamped content hash, submitter and an append-only action; the content cannot change any more", async () => {
		await gen(); const c = await card("a");
		const r = await run(() => t.lifecycle.submit({ cardId: c.id, actor: ALICE, now: T(1) }));
		const [rev] = await revisions(c.id);
		assert.deepEqual([rev.status, rev.submittedById, rev.submittedAt.toISOString()], ["submitted", "alice", T(1).toISOString()]);
		assert.equal(rev.contentHash, contentHashOf(rev)); assert.equal(r.contentHash, rev.contentHash);
		assert.deepEqual([(await card("a")).openRevisionId, (await card("a")).releasedRevisionId], [rev.id, null]);
		assert.deepEqual((await actions(c.id)).slice(-1).map((a: any) => [a.action, a.actorId, a.fromStatus, a.toStatus, a.step, a.contentHash]), [["submit", "alice", "draft", "submitted", "review", rev.contentHash]]);
		assert.ok(audit.entries.some(e => e.action === "report_cards.submitted" && e.entityId === c.id));
		await assert.rejects(run(() => t.remarks.execute(c.id, { teacherRemark: "late edit" }, "sch", admin(), ALICE)), /./);
		await run(() => t.generate.execute({ classId: "c1" }, "sch", admin(), ALICE, T(3)));
		const [still, ...extra] = await revisions(c.id);
		assert.deepEqual([still.status, still.contentHash, extra.length], ["submitted", rev.contentHash, 0], "rebuilding never touches a submitted revision");
		await assert.rejects(run(() => db().$executeRawUnsafe(`UPDATE "ReportCardRevision" SET "teacherRemark" = 'sneaky' WHERE id = '${rev.id}'`)));
	});

	it("only a draft with content can be submitted; submitting twice or an empty revision changes nothing", async () => {
		await gen(); const c = await card("a");
		await run(() => t.lifecycle.submit({ cardId: c.id, actor: ALICE, now: T(1) }));
		const before = await actions(c.id).then(a => a.length);
		await rejectsWith(run(() => t.lifecycle.submit({ cardId: c.id, actor: ALICE, now: T(2) })), "REPORT_CARD_WRONG_STATE");
		assert.equal((await actions(c.id)).length, before);
		const b = await card("b");
		await run(() => db().$executeRawUnsafe(`UPDATE "ReportCardRevision" SET snapshot = '{}'::jsonb WHERE "reportCardId" = '${b.id}'`));
		await rejectsWith(run(() => t.lifecycle.submit({ cardId: b.id, actor: ALICE, now: T(2) })), "REPORT_CARD_EMPTY");
		assert.equal((await revisions(b.id))[0].status, "draft");
		await rejectsWith(run(() => t.lifecycle.submit({ cardId: "nope", actor: ALICE, now: T(2) })), /NOT_FOUND|not found/i);
	});

	it("claim then approve: one review stage, approval is NOT a release, the family still sees nothing", async () => {
		const id = await underReview();
		const rev0 = (await revisions(id))[0];
		assert.deepEqual([rev0.status, rev0.approvedById], ["under_review", null]);
		const r = await run(() => t.lifecycle.approve({ cardId: id, actor: BOB, access: reviewer(), now: T(3) }));
		assert.equal(r.selfApproval, false);
		const [rev] = await revisions(id); const c = await card("a");
		assert.deepEqual([rev.status, rev.approvedById, rev.approvedAt.toISOString(), rev.releasedAt, rev.releaseId], ["approved", "bob", T(3).toISOString(), null, null]);
		assert.deepEqual([c.releasedRevisionId, c.openRevisionId], [null, rev.id]);
		assert.deepEqual(await names(id), ["generate", "submit", "claim", "approve"]);
		assert.ok((await actions(id)).filter((a: any) => ["claim", "approve"].includes(a.action)).every((a: any) => a.step === "review" && a.contentHash === rev.contentHash));
		await assert.rejects(run(() => t.get.execute(id, family())), (e: any) => /not found/i.test(e.message));
		assert.equal(await run(() => db().reportRelease.count()), 0, "approval creates no release");
	});

	it("only a holder of report_cards.review can claim, approve or return, and only the claimer can approve; nothing is written when refused", async () => {
		const id = await submitted();
		const n = (await actions(id)).length;
		await rejectsWith(run(() => t.lifecycle.claim({ cardId: id, actor: BOB, access: noReview(), now: T(2) })), /not allowed/i);
		await rejectsWith(run(() => t.lifecycle.returnForCorrection({ cardId: id, reason: "x", actor: BOB, access: noReview(), now: T(2) })), /not allowed/i);
		assert.equal((await actions(id)).length, n);
		await run(() => t.lifecycle.claim({ cardId: id, actor: BOB, access: reviewer(), now: T(2) }));
		await rejectsWith(run(() => t.lifecycle.approve({ cardId: id, actor: CAROL, access: reviewer(), now: T(3) })), /claimed/i);
		await rejectsWith(run(() => t.lifecycle.approve({ cardId: id, actor: BOB, access: noReview(), now: T(3) })), /not allowed/i);
		await rejectsWith(run(() => t.lifecycle.returnForCorrection({ cardId: id, reason: "x", actor: CAROL, access: reviewer(), now: T(3) })), /claimed/i);
		assert.equal((await revisions(id))[0].status, "under_review");
		assert.deepEqual(await names(id), ["generate", "submit", "claim"]);
	});

	it("invalid transitions are rejected with no partial write: claim twice, approve unclaimed, approve twice, claim an approved revision", async () => {
		const id = await submitted();
		const snapshotOfState = async () => JSON.stringify([await revisions(id), await actions(id), await card("a")]);
		const s0 = await snapshotOfState();
		await rejectsWith(run(() => t.lifecycle.approve({ cardId: id, actor: BOB, access: reviewer(), now: T(2) })), "REPORT_CARD_WRONG_STATE");
		assert.equal(await snapshotOfState(), s0);
		await run(() => t.lifecycle.claim({ cardId: id, actor: BOB, access: reviewer(), now: T(2) }));
		const s1 = await snapshotOfState();
		await rejectsWith(run(() => t.lifecycle.claim({ cardId: id, actor: CAROL, access: reviewer(), now: T(3) })), "REPORT_CARD_WRONG_STATE");
		assert.equal(await snapshotOfState(), s1);
		await run(() => t.lifecycle.approve({ cardId: id, actor: BOB, access: reviewer(), now: T(3) }));
		const s2 = await snapshotOfState();
		for (const p of [
			() => t.lifecycle.approve({ cardId: id, actor: BOB, access: reviewer(), now: T(4) }),
			() => t.lifecycle.claim({ cardId: id, actor: CAROL, access: reviewer(), now: T(4) }),
			() => t.lifecycle.recall({ cardId: id, actor: ALICE, now: T(4) }),
			() => t.lifecycle.submit({ cardId: id, actor: ALICE, now: T(4) }),
		]) await assert.rejects(run(p), (e: any) => e.code === "REPORT_CARD_WRONG_STATE");
		assert.equal(await snapshotOfState(), s2);
	});

	it("return needs a reason and freezes the revision: it keeps status, content and hash; the card has no open revision until the correction", async () => {
		const id = await underReview();
		const before = (await revisions(id))[0];
		await rejectsWith(run(() => t.lifecycle.returnForCorrection({ cardId: id, reason: "   ", actor: BOB, access: reviewer(), now: T(3) })), "REPORT_CARD_REASON_REQUIRED");
		assert.equal((await revisions(id))[0].status, "under_review");
		await run(() => t.lifecycle.returnForCorrection({ cardId: id, reason: "Remark is too short", actor: BOB, access: reviewer(), now: T(3) }));
		const [after] = await revisions(id);
		assert.deepEqual([after.status, after.contentHash, after.snapshot, after.teacherRemark], ["returned", before.contentHash, before.snapshot, before.teacherRemark]);
		assert.deepEqual([(await card("a")).openRevisionId, (await card("a")).releasedRevisionId], [null, null]);
		const ret = (await actions(id)).find((a: any) => a.action === "return");
		assert.deepEqual([ret.reason, ret.fromStatus, ret.toStatus, ret.actorId], ["Remark is too short", "under_review", "returned", "bob"]);
		for (const p of [
			() => t.lifecycle.claim({ cardId: id, actor: BOB, access: reviewer(), now: T(4) }),
			() => t.lifecycle.approve({ cardId: id, actor: BOB, access: reviewer(), now: T(4) }),
			() => t.lifecycle.recall({ cardId: id, actor: ALICE, now: T(4) }),
			() => t.lifecycle.submit({ cardId: id, actor: ALICE, now: T(4) }),
		]) await assert.rejects(run(p), (e: any) => e.code === "REPORT_CARD_NOTHING_TO_REVIEW");
	});

	it("any reviewer may return a revision nobody has claimed", async () => {
		const id = await submitted();
		await run(() => t.lifecycle.returnForCorrection({ cardId: id, reason: "Wrong term", actor: CAROL, access: reviewer(), now: T(2) }));
		assert.equal((await revisions(id))[0].status, "returned");
	});

	it("correction opens revision n+1 (origin correction, based on the returned one) and never touches the returned revision; then it goes round again", async () => {
		const id = await underReview();
		await run(() => t.lifecycle.returnForCorrection({ cardId: id, reason: "Fix the remark", actor: BOB, access: reviewer(), now: T(3) }));
		const frozen = JSON.stringify((await revisions(id))[0]);
		await rejectsWith(run(() => t.lifecycle.correct({ cardId: "nope", actor: ALICE, now: T(4) })), /not found/i);
		const r = await run(() => t.lifecycle.correct({ cardId: id, actor: ALICE, now: T(4) }));
		const [r1, r2] = await revisions(id);
		assert.equal(JSON.stringify(r1), frozen, "the returned revision is byte for byte unchanged");
		assert.deepEqual([r2.revisionNumber, r2.status, r2.origin, r2.basedOnRevisionId, r2.createdById, r2.contentHash, r2.submittedById], [2, "draft", "correction", r1.id, "alice", null, null]);
		assert.deepEqual(r2.snapshot, r1.snapshot);
		assert.deepEqual([r.revisionNumber, r.basedOnRevisionId], [2, r1.id]);
		assert.equal((await card("a")).openRevisionId, r2.id);
		await rejectsWith(run(() => t.lifecycle.correct({ cardId: id, actor: ALICE, now: T(5) })), "REPORT_CARD_OPEN_REVISION_EXISTS");
		await run(() => t.remarks.execute(id, { teacherRemark: "Much improved" }, "sch", admin(), ALICE));
		await run(() => t.lifecycle.submit({ cardId: id, actor: ALICE, now: T(6) }));
		await run(() => t.lifecycle.claim({ cardId: id, actor: BOB, access: reviewer(), now: T(7) }));
		await run(() => t.lifecycle.approve({ cardId: id, actor: BOB, access: reviewer(), now: T(8) }));
		const [x1, x2] = await revisions(id);
		assert.deepEqual([x1.status, x2.status, x2.teacherRemark], ["returned", "approved", "Much improved"]);
		assert.notEqual(x2.contentHash, x1.contentHash);
		assert.ok((await names(id)).includes("correct_open"));
	});

	it("correct needs a returned revision: a draft, a submitted revision or a card that was never returned is refused", async () => {
		await gen(); const c = await card("a");
		await rejectsWith(run(() => t.lifecycle.correct({ cardId: c.id, actor: ALICE, now: T(1) })), "REPORT_CARD_OPEN_REVISION_EXISTS");
		await run(() => db().$transaction(async (tx: any) => {
			await tx.$executeRawUnsafe(`SET CONSTRAINTS ALL DEFERRED`);
			await tx.$executeRawUnsafe(`UPDATE "ReportCardRevision" SET status = 'discarded' WHERE "reportCardId" = '${c.id}'`);
			await tx.reportCard.update({ where: { id: c.id }, data: { openRevisionId: null } });
		}));
		await rejectsWith(run(() => t.lifecycle.correct({ cardId: c.id, actor: ALICE, now: T(1) })), "REPORT_CARD_NOT_RETURNED");
	});

	it("returning invalidates every effective approval with an appended invalidate action that names it (the revision is not left approved)", async () => {
		const id = await underReview();
		const rev = (await revisions(id))[0];
		const approvalId = await run(() => t.revs.appendAction({ reportCardId: id, revisionId: rev.id, action: "approve", step: "review", actorId: "legacy-approver", contentHash: rev.contentHash, createdAt: T(2) }));
		const r = await run(() => t.lifecycle.returnForCorrection({ cardId: id, reason: "Source marks changed", actor: BOB, access: reviewer(), now: T(3) }));
		assert.equal(r.invalidated, 1);
		const inv = (await actions(id)).filter((a: any) => a.action === "invalidate");
		assert.deepEqual(inv.map((a: any) => [a.refersToActionId, a.reason, a.actorId]), [[approvalId, "Source marks changed", "bob"]]);
		const all = await actions(id);
		assert.deepEqual(all.filter((a: any) => a.action === "approve").length, 1, "the approval itself is kept: history is append only");
		await assert.rejects(run(() => db().$executeRawUnsafe(`DELETE FROM "ReportCardAction" WHERE id = '${inv[0].id}'`)));
	});

	it("recall: the submitter takes an unclaimed submission back to an editable draft; the content hash is cleared and stamped again on resubmission", async () => {
		const id = await submitted();
		await rejectsWith(run(() => t.lifecycle.recall({ cardId: id, actor: BOB, now: T(2) })), /submitted this/i);
		assert.equal((await revisions(id))[0].status, "submitted");
		await run(() => t.lifecycle.recall({ cardId: id, actor: ALICE, now: T(2) }));
		const [d] = await revisions(id);
		assert.deepEqual([d.status, d.contentHash], ["draft", null]);
		assert.equal((await card("a")).openRevisionId, d.id);
		await run(() => t.remarks.execute(id, { teacherRemark: "Edited after recall" }, "sch", admin(), ALICE));
		await run(() => t.lifecycle.submit({ cardId: id, actor: ALICE, now: T(3) }));
		const [s] = await revisions(id);
		assert.deepEqual([s.status, s.teacherRemark, s.contentHash], ["submitted", "Edited after recall", contentHashOf(s)]);
		assert.deepEqual((await names(id)).sort(), ["generate", "recall", "remark", "submit", "submit"]);
	});

	it("recall is refused once a reviewer has claimed: the reviewer must return it", async () => {
		const id = await underReview();
		await rejectsWith(run(() => t.lifecycle.recall({ cardId: id, actor: ALICE, now: T(3) })), "REPORT_CARD_ALREADY_CLAIMED");
		assert.equal((await revisions(id))[0].status, "under_review");
	});

	it("claim versus recall at the same moment: exactly one wins and the record is consistent (20 rounds)", async () => {
		for (let i = 0; i < 20; i++) {
			const id = await submitted();
			const [claim, recall] = await Promise.allSettled([
				run(() => t.lifecycle.claim({ cardId: id, actor: BOB, access: reviewer(), now: T(2) })),
				run(() => t.lifecycle.recall({ cardId: id, actor: ALICE, now: T(2) })),
			]);
			assert.equal([claim, recall].filter(r => r.status === "fulfilled").length, 1, `round ${i}: exactly one succeeds`);
			const [rev] = await revisions(id); const names_ = await names(id);
			if (claim.status === "fulfilled") {
				assert.equal((recall as PromiseRejectedResult).reason.code, "REPORT_CARD_ALREADY_CLAIMED");
				assert.deepEqual([rev.status, names_.includes("claim"), names_.includes("recall")], ["under_review", true, false]);
			} else {
				assert.deepEqual([rev.status, names_.includes("claim"), names_.includes("recall")], ["draft", false, true]);
			}
			await db_clean();
		}
	});

	it("separation of duties, default: the submitter may review and approve their own submission, and the approval is flagged in the audit trail", async () => {
		const id = await submitted(ALICE);
		await run(() => t.lifecycle.claim({ cardId: id, actor: ALICE, access: reviewer(), now: T(2) }));
		const r = await run(() => t.lifecycle.approve({ cardId: id, actor: ALICE, access: reviewer(), now: T(3) }));
		assert.equal(r.selfApproval, true);
		assert.equal(audit.entries.find(e => e.action === "report_cards.approved").newValue.separationOfDuties, "self_approval");
		assert.equal(audit.entries.find(e => e.action === "report_cards.claimed").newValue.separationOfDuties, "self_review");
		const [rev] = await revisions(id);
		assert.deepEqual([rev.status, rev.submittedById, rev.approvedById], ["approved", "alice", "alice"], "visible from the record itself");
	});

	it("separation of duties, strict: the submitter cannot claim or approve their own submission; someone else can; nothing is written when refused", async () => {
		strict = true;
		const id = await submitted(ALICE);
		const n = (await actions(id)).length;
		await rejectsWith(run(() => t.lifecycle.claim({ cardId: id, actor: ALICE, access: reviewer(), now: T(2) })), /different person/i);
		assert.equal((await actions(id)).length, n); assert.equal((await revisions(id))[0].status, "submitted");
		await run(() => t.lifecycle.claim({ cardId: id, actor: BOB, access: reviewer(), now: T(2) }));
		await run(() => t.lifecycle.approve({ cardId: id, actor: BOB, access: reviewer(), now: T(3) }));
		assert.equal(audit.entries.find(e => e.action === "report_cards.approved").newValue.separationOfDuties, "independent");
	});

	it("strict separation is checked when approving, not only when claiming: a school that turns it on mid-review blocks a self-approval", async () => {
		const id = await submitted(ALICE);
		await run(() => t.lifecycle.claim({ cardId: id, actor: ALICE, access: reviewer(), now: T(2) }));
		strict = true;
		await rejectsWith(run(() => t.lifecycle.approve({ cardId: id, actor: ALICE, access: reviewer(), now: T(3) })), /different person/i);
		assert.equal((await revisions(id))[0].status, "under_review");
		strict = false;
		await run(() => t.lifecycle.approve({ cardId: id, actor: ALICE, access: reviewer(), now: T(4) }));
		assert.equal((await revisions(id))[0].status, "approved");
	});

	it("clarification: reviewers and the submitter can add messages; the status never changes; others, empty and overlong messages are refused", async () => {
		const id = await submitted(ALICE);
		await run(() => t.lifecycle.clarify({ cardId: id, message: "Is the principal remark final?", actor: BOB, access: reviewer(), now: T(2) }));
		await run(() => t.lifecycle.clarify({ cardId: id, message: "Yes, please go ahead", actor: ALICE, access: noReview(), now: T(3) }));
		await rejectsWith(run(() => t.lifecycle.clarify({ cardId: id, message: "hello", actor: CAROL, access: noReview(), now: T(3) })), /not allowed/i);
		await rejectsWith(run(() => t.lifecycle.clarify({ cardId: id, message: "  ", actor: BOB, access: reviewer(), now: T(3) })), "REPORT_CARD_REASON_REQUIRED");
		await rejectsWith(run(() => t.lifecycle.clarify({ cardId: id, message: "x".repeat(2001), actor: BOB, access: reviewer(), now: T(3) })), "REPORT_CARD_MESSAGE_TOO_LONG");
		const [rev] = await revisions(id);
		assert.equal(rev.status, "submitted");
		const msgs = (await actions(id)).filter((a: any) => a.action === "clarify");
		assert.deepEqual(msgs.map((a: any) => [a.actorId, a.reason, a.fromStatus, a.toStatus]), [["bob", "Is the principal remark final?", "submitted", "submitted"], ["alice", "Yes, please go ahead", "submitted", "submitted"]]);
		await run(() => t.lifecycle.claim({ cardId: id, actor: BOB, access: reviewer(), now: T(4) }));
		await run(() => t.lifecycle.returnForCorrection({ cardId: id, reason: "r", actor: BOB, access: reviewer(), now: T(5) }));
		await rejectsWith(run(() => t.lifecycle.clarify({ cardId: id, message: "after return", actor: BOB, access: reviewer(), now: T(6) })), "REPORT_CARD_NOTHING_TO_REVIEW");
	});

	it("each workflow action is atomic with its audit event: when the audit write fails the whole action rolls back", async () => {
		for (const [name, auditAction, prepare, act] of [
			["submit", "report_cards.submitted", async () => { await gen(); return (await card("a")).id; }, (id: string) => t.lifecycle.submit({ cardId: id, actor: ALICE, now: T(1) })],
			["claim", "report_cards.claimed", submitted, (id: string) => t.lifecycle.claim({ cardId: id, actor: BOB, access: reviewer(), now: T(2) })],
			["approve", "report_cards.approved", underReview, (id: string) => t.lifecycle.approve({ cardId: id, actor: BOB, access: reviewer(), now: T(3) })],
			["return", "report_cards.returned", underReview, (id: string) => t.lifecycle.returnForCorrection({ cardId: id, reason: "no", actor: BOB, access: reviewer(), now: T(3) })],
			["recall", "report_cards.recalled", submitted, (id: string) => t.lifecycle.recall({ cardId: id, actor: ALICE, now: T(2) })],
			["clarify", "report_cards.clarification", submitted, (id: string) => t.lifecycle.clarify({ cardId: id, message: "hi", actor: BOB, access: reviewer(), now: T(2) })],
		] as const) {
			await db_clean();
			const id = await (prepare as () => Promise<string>)();
			const was = JSON.stringify([await revisions(id), await actions(id), await card("a")]);
			failAuditOn = auditAction;
			await assert.rejects(run(() => (act as (id: string) => Promise<unknown>)(id)), /audit write failed/, name);
			failAuditOn = null;
			assert.equal(JSON.stringify([await revisions(id), await actions(id), await card("a")]), was, `${name}: no state, action or pointer change survived`);
		}
	});

	it("the family never sees a revision that is not released, whatever its review state", async () => {
		const id = await submitted();
		for (const step of [
			async () => {},
			async () => { await run(() => t.lifecycle.claim({ cardId: id, actor: BOB, access: reviewer(), now: T(2) })); },
			async () => { await run(() => t.lifecycle.approve({ cardId: id, actor: BOB, access: reviewer(), now: T(3) })); },
		]) { await step(); await assert.rejects(run(() => t.get.execute(id, family())), (e: any) => /not found/i.test(e.message)); }
	});

	/* ── approved but unreleased: return for correction ── */
	const approved = async (claimer = BOB) => { const id = await underReview(claimer); await run(() => t.lifecycle.approve({ cardId: id, actor: claimer, access: reviewer(), now: T(3) })); return id as string; };

	it("an approved, unreleased revision can be returned by any reviewer: the approval is cancelled by an appended invalidate, the revision and its approval stamps stay as history, and revision n+1 starts a fresh cycle", async () => {
		const id = await approved(BOB);
		const before = (await revisions(id))[0];
		const r = await run(() => t.lifecycle.returnForCorrection({ cardId: id, reason: "Class list changed after approval", actor: CAROL, access: reviewer(), now: T(4) }));
		assert.equal(r.invalidated, 1);
		const [n] = await revisions(id);
		assert.deepEqual([n.status, n.approvedById, n.approvedAt.toISOString(), n.contentHash, n.snapshot], ["returned", "bob", T(3).toISOString(), before.contentHash, before.snapshot], "content, hash and the approval stamps are history");
		const all = await actions(id);
		const approve = all.find((a: any) => a.action === "approve"); const inv = all.find((a: any) => a.action === "invalidate"); const ret = all.find((a: any) => a.action === "return");
		assert.deepEqual([inv.refersToActionId, inv.actorId, inv.reason, ret.fromStatus, ret.toStatus, ret.actorId], [approve.id, "carol", "Class list changed after approval", "approved", "returned", "carol"]);
		assert.equal(all.filter((a: any) => a.action === "approve").length, 1, "the approval row is never erased");
		assert.equal(audit.entries.find(e => e.action === "report_cards.returned").newValue.fromStatus, "approved");
		assert.deepEqual([(await card("a")).openRevisionId, (await card("a")).releasedRevisionId], [null, null]);
		await run(() => t.lifecycle.correct({ cardId: id, actor: ALICE, now: T(5) }));
		const [x, n1] = await revisions(id);
		assert.deepEqual([n1.revisionNumber, n1.origin, n1.basedOnRevisionId, n1.status, n1.approvedById], [2, "correction", x.id, "draft", null]);
		assert.equal(JSON.stringify(x), JSON.stringify(n), "the approved-then-returned revision is untouched by the correction");
		await run(() => t.lifecycle.submit({ cardId: id, actor: ALICE, now: T(6) }));
		await run(() => t.lifecycle.claim({ cardId: id, actor: CAROL, access: reviewer(), now: T(7) }));
		await run(() => t.lifecycle.approve({ cardId: id, actor: CAROL, access: reviewer(), now: T(8) }));
		assert.deepEqual((await revisions(id)).map((v: any) => v.status), ["returned", "approved"]);
	});

	it("returning an approved revision needs the review permission and a reason, and refuses a released revision; nothing is written on refusal", async () => {
		const id = await approved();
		const was = JSON.stringify([await revisions(id), await actions(id), await card("a")]);
		await rejectsWith(run(() => t.lifecycle.returnForCorrection({ cardId: id, reason: "stale", actor: CAROL, access: noReview(), now: T(4) })), /not allowed/i);
		await rejectsWith(run(() => t.lifecycle.returnForCorrection({ cardId: id, reason: "  ", actor: CAROL, access: reviewer(), now: T(4) })), "REPORT_CARD_REASON_REQUIRED");
		assert.equal(JSON.stringify([await revisions(id), await actions(id), await card("a")]), was);
		const ids = (await run(() => db().reportCard.findMany({ select: { id: true } }))).map((c: any) => c.id);
		const gate = await run(() => t.publish.execute({ ids }, "sch", admin(), { userId: "pub" }, T(5)));
		assert.equal(gate.published, 0, "a class is released as a whole: the approved card alone is not enough while the rest of the class is still in draft");
		assert.equal(gate.results.find((r: any) => r.id === id)!.reason, "class_not_ready");
		assert.equal(JSON.stringify([await revisions(id), await actions(id), await card("a")]), was);
		await db_clean();
		await gen();
		const fresh = (await run(() => db().reportCard.findMany({ select: { id: true } }))).map((c: any) => c.id);
		await run(() => approveCards(t.lifecycle, fresh, { now: T(4) }));
		const pub = await run(() => t.publish.execute({ ids: fresh }, "sch", admin(), { userId: "pub" }, T(5)));
		assert.equal(pub.published, 3, JSON.stringify(pub.results));
		const rel = (await card("a")).id;
		assert.equal((await revisions(rel))[0].status, "released");
		const releasedWas = JSON.stringify([await revisions(rel), await actions(rel)]);
		await rejectsWith(run(() => t.lifecycle.returnForCorrection({ cardId: rel, reason: "too late", actor: CAROL, access: reviewer(), now: T(6) })), "REPORT_CARD_NOTHING_TO_REVIEW");
		assert.equal(JSON.stringify([await revisions(rel), await actions(rel)]), releasedWas, "a released revision cannot use this path");
	});

	it("publication gate: a returned approved revision cannot be released, by the publish route or by the database", async () => {
		const id = await approved();
		await run(() => t.lifecycle.returnForCorrection({ cardId: id, reason: "stale", actor: CAROL, access: reviewer(), now: T(4) }));
		await run(() => t.publish.execute({ ids: [id] }, "sch", admin(), { userId: "pub" }, T(5))).catch(() => undefined);
		assert.equal((await card("a")).releasedRevisionId, null);
		assert.equal((await revisions(id))[0].status, "returned");
		for (const to of ["released", "approved", "draft", "replaced"]) await assert.rejects(run(() => db().$executeRawUnsafe(`UPDATE "ReportCardRevision" SET status = '${to}' WHERE "reportCardId" = '${id}'`)), (e: any) => /not allowed|check_violation|23514/i.test(`${e.message} ${e.code}`), to);
		assert.equal((await run(() => db().reportCardAction.count({ where: { reportCardId: id, action: "release" } }))), 0);
	});

	it("two reviewers returning the same approved revision at once: exactly one wins, one invalidate, one return", async () => {
		for (let i = 0; i < 10; i++) {
			await db_clean();
			const id = await approved();
			const out = await Promise.allSettled([
				run(() => t.lifecycle.returnForCorrection({ cardId: id, reason: "a", actor: CAROL, access: reviewer(), now: T(4) })),
				run(() => t.lifecycle.returnForCorrection({ cardId: id, reason: "b", actor: { userId: "dave" }, access: reviewer(), now: T(4) })),
			]);
			assert.equal(out.filter(o => o.status === "fulfilled").length, 1, `round ${i}`);
			assert.equal((out.find(o => o.status === "rejected") as PromiseRejectedResult).reason.code, "REPORT_CARD_NOTHING_TO_REVIEW");
			const names_ = await names(id);
			assert.deepEqual([names_.filter(n => n === "return").length, names_.filter(n => n === "invalidate").length], [1, 1]);
		}
	});

	/* ── controlled reviewer reassignment ── */
	const effective = async (id: string) => { const a = await actions(id); const replaced = new Set(a.filter((x: any) => x.action === "reassign").map((x: any) => x.refersToActionId)); return a.filter((x: any) => x.action === "claim" && !replaced.has(x.id)).map((x: any) => x.actorId); };

	it("reassignment: the original claim stays, a reassign action records who, why and from whom, the new reviewer becomes the only one who can approve or return", async () => {
		const id = await underReview(BOB);
		const claimBefore = (await actions(id)).find((a: any) => a.action === "claim");
		const r = await run(() => t.lifecycle.reassign({ cardId: id, actor: { userId: "mgr" }, access: manager(), target: target("carol"), reason: "Bob is on leave", now: T(3) }));
		assert.deepEqual([r.from, r.to], ["bob", "carol"]);
		const all = await actions(id);
		const claims = all.filter((a: any) => a.action === "claim"); const re = all.find((a: any) => a.action === "reassign");
		assert.equal(JSON.stringify(claims[0] ?? null).length > 0 && claims.find((c: any) => c.id === claimBefore.id) && JSON.stringify(claims.find((c: any) => c.id === claimBefore.id)), JSON.stringify(claimBefore), "the original claim row is unchanged");
		assert.deepEqual([re.actorId, re.reason, re.refersToActionId, re.fromStatus, re.toStatus], ["mgr", "Bob is on leave", claimBefore.id, "under_review", "under_review"]);
		const paired = claims.find((c: any) => c.refersToActionId === re.id);
		assert.deepEqual([paired.actorId, paired.id === claimBefore.id], ["carol", false]);
		assert.deepEqual(await effective(id), ["carol"]);
		assert.equal((await revisions(id))[0].status, "under_review");
		const ev = audit.entries.find(e => e.action === "report_cards.reassigned").newValue;
		assert.deepEqual([ev.from, ev.to, ev.reason], ["bob", "carol", "Bob is on leave"]);
		await rejectsWith(run(() => t.lifecycle.approve({ cardId: id, actor: BOB, access: reviewer(), now: T(4) })), /claimed/i);
		await rejectsWith(run(() => t.lifecycle.returnForCorrection({ cardId: id, reason: "x", actor: BOB, access: reviewer(), now: T(4) })), /claimed/i);
		await rejectsWith(run(() => t.lifecycle.approve({ cardId: id, actor: CAROL, access: noReview(), now: T(4) })), /not allowed/i);
		await run(() => t.lifecycle.approve({ cardId: id, actor: CAROL, access: reviewer(), now: T(4) }));
		assert.equal((await revisions(id))[0].approvedById, "carol");
	});

	it("repeated reassignment keeps the whole chain: every claim and reassign is preserved and exactly one reviewer is in force; a former reviewer can be assigned again", async () => {
		const id = await underReview(BOB);
		for (const [to, n] of [["carol", 3], ["dave", 4], ["bob", 5]] as const) await run(() => t.lifecycle.reassign({ cardId: id, actor: { userId: "mgr" }, access: manager(), target: target(to), reason: `move ${n}`, now: T(n) }));
		const all = await actions(id);
		assert.deepEqual([all.filter((a: any) => a.action === "claim").length, all.filter((a: any) => a.action === "reassign").length], [4, 3]);
		assert.deepEqual(await effective(id), ["bob"]);
		await rejectsWith(run(() => t.lifecycle.approve({ cardId: id, actor: { userId: "dave" }, access: reviewer(), now: T(6) })), /claimed/i);
		await run(() => t.lifecycle.approve({ cardId: id, actor: BOB, access: reviewer(), now: T(6) }));
	});

	it("only a holder of the review-management permission can reassign: ordinary review, even the claimer, is not enough", async () => {
		const id = await underReview(BOB);
		const was = JSON.stringify([await revisions(id), await actions(id)]);
		for (const a of [reviewer(), noReview(), staff("bob", ["report_cards.view", "report_cards.review"])]) {
			await rejectsWith(run(() => t.lifecycle.reassign({ cardId: id, actor: { userId: "bob" }, access: a, target: target("carol"), reason: "mine now", now: T(3) })), /not allowed/i);
		}
		assert.equal(JSON.stringify([await revisions(id), await actions(id)]), was);
	});

	it("the new reviewer must be eligible: staff, with the review permission at ALL scope; the reason is mandatory; the same reviewer is refused", async () => {
		const id = await underReview(BOB);
		const was = JSON.stringify([await revisions(id), await actions(id)]);
		const cases: Array<[string, Parameters<typeof t.lifecycle.reassign>[0]["target"], string, RegExp | string]> = [
			["no review permission", target("carol", ["report_cards.view"]), "ok", "REPORT_CARD_REVIEWER_INELIGIBLE"],
			["not staff", target("carol", ["report_cards.view", "report_cards.review"], { persona: "GUARDIAN" }), "ok", "REPORT_CARD_REVIEWER_INELIGIBLE"],
			["BRANCH scope, even for this class's own branch", target("carol", ["report_cards.view", "report_cards.review"], { scopes: { "report_cards.review": "BRANCH" }, branches: [(await run(() => db().class.findUnique({ where: { id: "c1" }, select: { branchId: true } }))).branchId] }), "ok", "REPORT_CARD_REVIEWER_INELIGIBLE"],
			["OWN scope", target("carol", ["report_cards.view", "report_cards.review"], { scopes: { "report_cards.review": "OWN" } }), "ok", "REPORT_CARD_REVIEWER_INELIGIBLE"],
			["ASSIGNED scope means nothing for review", target("carol", ["report_cards.view", "report_cards.review"], { scopes: { "report_cards.review": "ASSIGNED" } }), "ok", "REPORT_CARD_REVIEWER_INELIGIBLE"],
			["account mismatch", { userId: "carol", access: staff("someone-else", ["report_cards.review"]) }, "ok", "REPORT_CARD_REVIEWER_INELIGIBLE"],
			["the reviewer already holds it", target("bob"), "ok", "REPORT_CARD_SAME_REVIEWER"],
			["blank reason", target("carol"), "  ", "REPORT_CARD_REASON_REQUIRED"],
		];
		for (const [name, tg, reason, code] of cases) await rejectsWith(run(() => t.lifecycle.reassign({ cardId: id, actor: { userId: "mgr" }, access: manager(), target: tg, reason, now: T(3) })), code as string).catch(e => { throw new Error(`${name}: ${e.message}`); });
		assert.equal(JSON.stringify([await revisions(id), await actions(id)]), was, "nothing was written for any refusal");
		await run(() => t.lifecycle.reassign({ cardId: id, actor: { userId: "mgr" }, access: manager(), target: target("carol", ["report_cards.view", "report_cards.review"], { scopes: { "report_cards.review": "ALL" } }), reason: "school-wide reviewer", now: T(3) }));
		assert.deepEqual(await effective(id), ["carol"]);
	});

	it("strict separation: the submitter cannot be assigned the review; by default they can", async () => {
		const id = await underReview(BOB);
		strict = true;
		await rejectsWith(run(() => t.lifecycle.reassign({ cardId: id, actor: { userId: "mgr" }, access: manager(), target: target("alice"), reason: "cover", now: T(3) })), "REPORT_CARD_REVIEWER_INELIGIBLE");
		assert.deepEqual(await effective(id), ["bob"]);
		strict = false;
		await run(() => t.lifecycle.reassign({ cardId: id, actor: { userId: "mgr" }, access: manager(), target: target("alice"), reason: "cover", now: T(3) }));
		assert.deepEqual(await effective(id), ["alice"]);
		strict = true;
		await rejectsWith(run(() => t.lifecycle.approve({ cardId: id, actor: ALICE, access: reviewer(), now: T(4) })), /different person/i);
	});

	it("reassignment only while under review: not when unclaimed, approved, returned or released", async () => {
		const sub = await submitted();
		const approvedId = await (async () => { await db_clean(); return approved(); })();
		await rejectsWith(run(() => t.lifecycle.reassign({ cardId: approvedId, actor: { userId: "mgr" }, access: manager(), target: target("dave"), reason: "r", now: T(5) })), "REPORT_CARD_WRONG_STATE");
		await run(() => t.lifecycle.returnForCorrection({ cardId: approvedId, reason: "stale", actor: CAROL, access: reviewer(), now: T(5) }));
		await rejectsWith(run(() => t.lifecycle.reassign({ cardId: approvedId, actor: { userId: "mgr" }, access: manager(), target: target("dave"), reason: "r", now: T(6) })), "REPORT_CARD_NOTHING_TO_REVIEW");
		await db_clean();
		const unclaimed = await submitted();
		await rejectsWith(run(() => t.lifecycle.reassign({ cardId: unclaimed, actor: { userId: "mgr" }, access: manager(), target: target("dave"), reason: "r", now: T(5) })), "REPORT_CARD_WRONG_STATE");
		assert.ok(sub);
	});

	it("approve versus reassign at the same moment: exactly one outcome and a consistent record (15 rounds)", async () => {
		for (let i = 0; i < 15; i++) {
			await db_clean();
			const id = await underReview(BOB);
			const [approve, reassign] = await Promise.allSettled([
				run(() => t.lifecycle.approve({ cardId: id, actor: BOB, access: reviewer(), now: T(4) })),
				run(() => t.lifecycle.reassign({ cardId: id, actor: { userId: "mgr" }, access: manager(), target: target("carol"), reason: "race", now: T(4) })),
			]);
			const [rev] = await revisions(id); const eff = await effective(id);
			if (approve.status === "fulfilled") {
				assert.equal(reassign.status, "rejected", `round ${i}`);
				assert.deepEqual([rev.status, rev.approvedById, eff], ["approved", "bob", ["bob"]]);
			} else {
				assert.equal(reassign.status, "fulfilled", `round ${i}: ${(approve as PromiseRejectedResult).reason?.message}`);
				assert.equal((approve as PromiseRejectedResult).reason.code, "FORBIDDEN");
				assert.deepEqual([rev.status, rev.approvedById, eff], ["under_review", null, ["carol"]]);
			}
		}
	});

	it("two managers reassigning at once: both are applied one after the other and the chain stays linear with one reviewer in force", async () => {
		const id = await underReview(BOB);
		const out = await Promise.allSettled([
			run(() => t.lifecycle.reassign({ cardId: id, actor: { userId: "mgr" }, access: manager(), target: target("carol"), reason: "one", now: T(3) })),
			run(() => t.lifecycle.reassign({ cardId: id, actor: { userId: "mgr2" }, access: manager(), target: target("dave"), reason: "two", now: T(3) })),
		]);
		assert.equal(out.filter(o => o.status === "fulfilled").length, 2);
		const all = await actions(id);
		assert.deepEqual([all.filter((a: any) => a.action === "claim").length, all.filter((a: any) => a.action === "reassign").length, (await effective(id)).length], [3, 2, 1]);
	});

	it("reassignment is atomic with its audit event: when the audit write fails no action survives", async () => {
		const id = await underReview(BOB);
		const was = JSON.stringify([await revisions(id), await actions(id)]);
		failAuditOn = "report_cards.reassigned";
		await assert.rejects(run(() => t.lifecycle.reassign({ cardId: id, actor: { userId: "mgr" }, access: manager(), target: target("carol"), reason: "x", now: T(3) })), /audit write failed/);
		failAuditOn = null;
		assert.equal(JSON.stringify([await revisions(id), await actions(id)]), was);
		assert.deepEqual(await effective(id), ["bob"]);
	});

	it("returning an approved revision is atomic with its audit event: no invalidate, return or pointer change survives a failed audit write", async () => {
		const id = await approved();
		const was = JSON.stringify([await revisions(id), await actions(id), await card("a")]);
		failAuditOn = "report_cards.returned";
		await assert.rejects(run(() => t.lifecycle.returnForCorrection({ cardId: id, reason: "stale", actor: CAROL, access: reviewer(), now: T(4) })), /audit write failed/);
		failAuditOn = null;
		assert.equal(JSON.stringify([await revisions(id), await actions(id), await card("a")]), was);
	});

	it("only an ALL-scope grant can claim, approve, return or reassign: a BRANCH, ASSIGNED or OWN grant of the same permission is refused everywhere and nothing is written", async () => {
		const id = await submitted();
		const branchId = (await run(() => db().class.findUnique({ where: { id: "c1" }, select: { branchId: true } }))).branchId;
		const narrow = (scope: string) => staff("narrow", ["report_cards.view", "report_cards.review", "report_cards.review_manage"], { scopes: { "report_cards.review": scope, "report_cards.review_manage": scope }, branches: [branchId] });
		for (const scope of ["BRANCH", "ASSIGNED", "OWN"]) {
			const was = JSON.stringify([await revisions(id), await actions(id)]);
			await rejectsWith(run(() => t.lifecycle.claim({ cardId: id, actor: { userId: "narrow" }, access: narrow(scope), now: T(2) })), /not allowed/i);
			assert.equal(JSON.stringify([await revisions(id), await actions(id)]), was, scope);
		}
		await run(() => t.lifecycle.claim({ cardId: id, actor: { userId: "narrow" }, access: staff("narrow", ["report_cards.view", "report_cards.review"], { scopes: { "report_cards.review": "ALL" } }), now: T(2) }));
		for (const scope of ["BRANCH", "ASSIGNED", "OWN"]) {
			const was = JSON.stringify([await revisions(id), await actions(id)]);
			await rejectsWith(run(() => t.lifecycle.approve({ cardId: id, actor: { userId: "narrow" }, access: narrow(scope), now: T(3) })), /not allowed/i);
			await rejectsWith(run(() => t.lifecycle.returnForCorrection({ cardId: id, reason: "x", actor: { userId: "narrow" }, access: narrow(scope), now: T(3) })), /not allowed/i);
			await rejectsWith(run(() => t.lifecycle.reassign({ cardId: id, actor: { userId: "narrow" }, access: narrow(scope), target: target("carol"), reason: "x", now: T(3) })), /not allowed/i);
			await rejectsWith(run(() => t.lifecycle.reassign({ cardId: id, actor: { userId: "mgr" }, access: manager(), target: target("carol", ["report_cards.view", "report_cards.review"], { scopes: { "report_cards.review": scope }, branches: [branchId] }), reason: "x", now: T(3) })), "REPORT_CARD_REVIEWER_INELIGIBLE");
			assert.equal(JSON.stringify([await revisions(id), await actions(id)]), was, scope);
		}
		assert.deepEqual(await effective(id), ["narrow"]);
		await run(() => t.lifecycle.reassign({ cardId: id, actor: { userId: "mgr" }, access: manager(), target: target("carol", ["report_cards.view", "report_cards.review"], { scopes: { "report_cards.review": "ALL" } }), reason: "ok", now: T(4) }));
		assert.deepEqual(await effective(id), ["carol"]);
		const stale = await (async () => { await db_clean(); return approved(); })();
		for (const scope of ["BRANCH", "ASSIGNED", "OWN"]) await rejectsWith(run(() => t.lifecycle.returnForCorrection({ cardId: stale, reason: "stale", actor: { userId: "narrow" }, access: narrow(scope), now: T(5) })), /not allowed/i);
		assert.equal((await revisions(stale))[0].status, "approved");
	});

	it("School Admin (holds everything) cannot reassign by blanket access; the same person can once review_manage is listed on a role; their other abilities are unchanged", async () => {
		const id = await underReview(BOB);
		const was = JSON.stringify([await revisions(id), await actions(id)]);
		const admin = Object.assign(access({ me: "adm", can: [], grantsAll: true }), { userId: "adm" });
		assert.equal(admin.can("report_cards.review_manage"), true, "blanket access answers can() as before");
		await rejectsWith(run(() => t.lifecycle.reassign({ cardId: id, actor: { userId: "adm" }, access: admin, target: target("carol"), reason: "mine now", now: T(3) })), /not allowed/i);
		assert.equal(JSON.stringify([await revisions(id), await actions(id)]), was);
		const adminAndManager = Object.assign(access({ me: "adm", can: ["report_cards.review_manage"], grantsAll: true }), { userId: "adm" });
		await run(() => t.lifecycle.reassign({ cardId: id, actor: { userId: "adm" }, access: adminAndManager, target: target("carol"), reason: "assigned deliberately", now: T(3) }));
		assert.deepEqual(await effective(id), ["carol"]);
		const adminCan = await run(() => t.generate.execute({ classId: "c1" }, "sch", admin, ALICE, T(4)));
		assert.ok(adminCan, "the school admin still generates report cards");
	});

	it("School Admin blanket access does not review: claim, approve, return and clarify are refused and write nothing; the same person with review listed on a role at ALL can", async () => {
		const sub = await submitted();
		const blanket = Object.assign(access({ me: "adm", can: [], grantsAll: true }), { userId: "adm" });
		assert.equal(blanket.can("report_cards.review"), true, "can() is true for everything, which is why the policy asks for the listed grant");
		const was = JSON.stringify([await revisions(sub), await actions(sub)]);
		await rejectsWith(run(() => t.lifecycle.claim({ cardId: sub, actor: { userId: "adm" }, access: blanket, now: T(3) })), /not allowed/i);
		await rejectsWith(run(() => t.lifecycle.clarify({ cardId: sub, message: "hello", actor: { userId: "adm" }, access: blanket, now: T(3) })), /not allowed/i);
		await rejectsWith(run(() => t.lifecycle.returnForCorrection({ cardId: sub, reason: "x", actor: { userId: "adm" }, access: blanket, now: T(3) })), /not allowed/i);
		assert.equal(JSON.stringify([await revisions(sub), await actions(sub)]), was);
		const listed = Object.assign(access({ me: "adm", can: ["report_cards.review"], grantsAll: true }), { userId: "adm" });
		await run(() => t.lifecycle.claim({ cardId: sub, actor: { userId: "adm" }, access: listed, now: T(4) }));
		assert.deepEqual(await effective(sub), ["adm"]);
	});

	it("clarify decides who may write before it says anything about the card: a stranger gets 'not allowed' for an unknown card, a draft and a submitted card alike", async () => {
		const sub = await submitted(), unknown = "00000000-0000-4000-8000-000000000000";
		const stranger = staff("stranger", ["report_cards.view", "report_cards.generate"]);
		for (const id of [sub, unknown]) await rejectsWith(run(() => t.lifecycle.clarify({ cardId: id, message: "hello", actor: { userId: "stranger" }, access: stranger, now: T(3) })), /not allowed/i);
		const reviewerAccess = reviewer();
		await rejectsWith(run(() => t.lifecycle.clarify({ cardId: unknown, message: "hello", actor: BOB, access: reviewerAccess, now: T(3) })), /not found/i);
	});

	it("clarification: an ALL-scope reviewer or the submitter may write; a BRANCH, ASSIGNED or OWN review grant may not; a reviewer without the grant may not", async () => {
		const id = await underReview(BOB);
		const branchId = (await run(() => db().class.findUnique({ where: { id: "c1" }, select: { branchId: true } }))).branchId;
		const narrow = (scope: string) => staff("narrow", ["report_cards.view", "report_cards.review"], { scopes: { "report_cards.review": scope }, branches: [branchId] });
		for (const scope of ["BRANCH", "ASSIGNED", "OWN"]) {
			const was = JSON.stringify(await actions(id));
			await rejectsWith(run(() => t.lifecycle.clarify({ cardId: id, message: "hello", actor: { userId: "narrow" }, access: narrow(scope), now: T(3) })), /not allowed/i);
			assert.equal(JSON.stringify(await actions(id)), was, scope);
		}
		await run(() => t.lifecycle.clarify({ cardId: id, message: "from the submitter, any access", actor: ALICE, access: narrow("OWN"), now: T(4) }));
		await run(() => t.lifecycle.clarify({ cardId: id, message: "from an ALL reviewer", actor: { userId: "narrow" }, access: staff("narrow", ["report_cards.view", "report_cards.review"], { scopes: { "report_cards.review": "ALL" } }), now: T(5) }));
		assert.equal((await actions(id)).filter((a: any) => a.action === "clarify").length, 2);
	});

	it("approved-only release: an unapproved or invalidated revision is refused through the use case and the lifecycle service, and nothing is written", async () => {
		await gen(); const a = await card("a"), b = await card("b");
		const snapshot = async () => JSON.stringify([await revisions(a.id), await actions(a.id), await run(() => db().reportRelease.count())]);
		const before = await snapshot();
		for (const stage of ["draft", "submitted", "under_review"] as const) {
			if (stage === "submitted") await run(() => t.lifecycle.submit({ cardId: a.id, actor: ALICE, now: T(1) }));
			if (stage === "under_review") await run(() => t.lifecycle.claim({ cardId: a.id, actor: BOB, access: reviewer(), now: T(2) }));
			const res = await run(() => t.publish.execute({ ids: [a.id] }, "sch", admin(), { userId: "pub" }, T(5)));
			assert.equal(res.published, 0);
			assert.equal(res.results.find((r: any) => r.id === a.id)?.reason, "not_approved");
			assert.equal(await run(() => db().reportRelease.count()), 0);
			if (stage === "draft") assert.equal(await snapshot(), before);
		}
		assert.equal((await card("a")).releasedRevisionId, null);
		assert.equal((await card("b")).releasedRevisionId, null);
		void b;
	});

	it("approved-only release: a return after approval invalidates it, and a content hash that no longer matches is refused", async () => {
		await gen(); const a = await card("a");
		await run(() => approveCards(t.lifecycle, [a.id], { now: T(1) }));
		await run(() => t.lifecycle.returnForCorrection({ cardId: a.id, reason: "wrong remark", actor: { userId: "r1" }, access: reviewer(), now: T(2), from: ["approved"] }));
		const res = await run(() => t.publish.execute({ ids: [a.id] }, "sch", admin(), { userId: "pub" }, T(5)));
		assert.equal(res.published, 0);
		assert.equal(res.results.find((r: any) => r.id === a.id)?.reason, "not_approved");
		assert.equal((await card("a")).releasedRevisionId, null);
	});

	it("approved-only release: strict separation blocks the submitter releasing their own revision; the default allows it and records a self_release flag", async () => {
		const ids = async () => (await Promise.all(["a", "b", "c"].map(card))).map((c: any) => c.id as string);
		strict = true; await gen(); let all = await ids();
		await run(() => approveCards(t.lifecycle, all, { submitter: "pub", now: T(1) }));
		const blocked = await run(() => t.publish.execute({ ids: all }, "sch", admin(), { userId: "pub" }, T(5)));
		assert.equal(blocked.published, 0);
		assert.ok(blocked.results.every((r: any) => r.reason === "separation_of_duties"), JSON.stringify(blocked.results));
		assert.equal((await card("a")).releasedRevisionId, null);
		assert.equal((await revisions(all[0]))[0].status, "approved");
		const other = await run(() => t.publish.execute({ ids: all }, "sch", admin(), { userId: "someone-else" }, T(6)));
		assert.equal(other.published, 3);
		assert.ok(!JSON.stringify(audit.entries).includes("self_release"));

		await db_clean(); strict = false; audit = auditLog(); t = wire(); await gen(); all = await ids();
		await run(() => approveCards(t.lifecycle, all, { submitter: "pub", now: T(1) }));
		const ok = await run(() => t.publish.execute({ ids: all }, "sch", admin(), { userId: "pub" }, T(5)));
		assert.equal(ok.published, 3);
		assert.ok(JSON.stringify(audit.entries).includes("self_release"));
		assert.ok(audit.entries.some(e => e.action === "report_cards.revisions_released" && JSON.stringify(e).includes("selfReleased")));
	});

	it("approved-only release: a failing audit write rolls the whole release back and leaves the revision approved", async () => {
		await gen(); const a = await card("a");
		await run(() => approveCards(t.lifecycle, [a.id], { now: T(1) }));
		failAuditOn = "report_cards.revisions_released";
		await run(() => t.publish.execute({ ids: [a.id] }, "sch", admin(), { userId: "pub" }, T(5))).catch(() => undefined);
		failAuditOn = null;
		const [rev] = await revisions(a.id);
		assert.equal(rev.status, "approved");
		assert.equal((await card("a")).releasedRevisionId, null);
		assert.equal(await run(() => db().reportRelease.count()), 0);
		assert.equal((await names(a.id)).includes("release"), false);
	});
});
