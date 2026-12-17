/*
| R2.3 piece 1: the report-level review lifecycle on a REAL school database (real repositories, transactions and triggers).
| submit, claim, approve, return, correct, recall and clarify; one review stage (PD-1), separation of duties (PD-4), returned is frozen
| history and the correction is revision n+1 (G1), recall only while unclaimed (G2), clarification without a status change (G3).
| Only the mark-sheet world is simulated. Runs only against a database whose name contains "test".
*/
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createTestSchool, dbTestsEnabled, mainBranchId, skipReason, TestSchool } from "../helpers/test-database";
import { access, admin, auditLog, BANDS, fakeRepo, pub, worldWith } from "./helpers";
import { ReportCardsRepository } from "../../src/modules/report-cards/repositories/report-cards.repository";
import { ReportCardRevisionsRepository } from "../../src/modules/report-cards/repositories/report-card-revisions.repository";
import { ReportCardBuilder } from "../../src/modules/report-cards/services/report-card-builder.service";
import { ReportCardLifecycleService, contentHashOf } from "../../src/modules/report-cards/services/report-card-lifecycle.service";
import { GenerateReportCardsUseCase } from "../../src/modules/report-cards/usecases/generate-report-cards.usecase";
import { UpdateRemarksUseCase } from "../../src/modules/report-cards/usecases/update-remarks.usecase";
import { GetReportCardUseCase } from "../../src/modules/report-cards/usecases/report-cards-read.usecases";
import { defaultPreferences } from "../../src/foundation/settings.registry";

const NOW = new Date("2026-10-05T09:00:00Z");
const T = (m: number) => new Date(NOW.getTime() + m * 60000);
const reviewer = () => access({ me: "r1", can: ["report_cards.view", "report_cards.review"] });
const noReview = () => access({ me: "x", can: ["report_cards.view", "report_cards.generate"] });
const family = () => access({ persona: "GUARDIAN", me: "g1", can: ["report_cards.view"], scopes: { "report_cards.view": "OWN" } });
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
		return {
			revs, lifecycle,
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
			() => t.lifecycle.returnForCorrection({ cardId: id, reason: "late", actor: BOB, access: reviewer(), now: T(4) }),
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
});
