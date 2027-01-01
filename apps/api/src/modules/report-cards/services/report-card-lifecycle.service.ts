import { createHash } from "crypto";
import { withTenantTransaction } from "../../../infrastructure/database/prisma/prisma.client";
import type { AuditService } from "../../audit/services/audit.service";
import type { ReportCardsRepository } from "../repositories/report-cards.repository";
import type { CardState, ReportCardRevisionsRepository, RevisionRow } from "../repositories/report-card-revisions.repository";
import { CardSnapshot, isVisibleCard } from "../domain/report-card.policy";
import { assertMove, DEFAULT_REOPEN_POLICY, ReopenPolicy, REOPEN_POLICIES, requireReason } from "../domain/revision-lifecycle";
import { reportCardErrors } from "../domain/report-cards.errors";
import type { Access } from "../../../foundation/access.service";
import { preferencesOf, type PreferencesReader } from "../../../foundation/settings.registry";
import { REVIEW_STEP, STRICT_SEPARATION_SETTING, assertMayManageReviews, assertMayReview, mayReview, assertSeparation, claimerOf, effectiveClaim, reviewerIneligibleReason, cleanClarification, effectiveApprovals, isSelfReview } from "../domain/review-policy";

interface Dependencies { reportCardRevisionsRepository: ReportCardRevisionsRepository; reportCardsRepository: ReportCardsRepository; auditService: AuditService; schoolPreferencesService?: PreferencesReader }
export interface Actor { userId: string }
/** How a unit of work is made atomic. The app uses withTenantTransaction; unit tests with in-memory stores pass a plain call. */
export type TxRunner = <T>(work: () => Promise<T>) => Promise<T>;

export interface DraftContent {
	snapshot: CardSnapshot; sourceFingerprint: string[];
	totalScore: number | null; averageScore: number | null; position: number | null; totalStudents: number | null;
}
export type SaveDraftOutcome =
	| { outcome: "created" | "rebuilt"; cardId: string; revisionId: string; revisionNumber: number; slotCreated: boolean }
	| { outcome: "skipped_released"; cardId: string };

const stable = (v: unknown): unknown => Array.isArray(v) ? v.map(stable)
	: v && typeof v === "object" ? Object.fromEntries(Object.keys(v as object).sort().map(k => [k, stable((v as Record<string, unknown>)[k])])) : v;

/** Fingerprint of everything a family sees in a revision. Stamped when the revision leaves draft. */
export function contentHashOf(r: Pick<RevisionRow, "snapshot" | "teacherRemark" | "principalRemark" | "totalScore" | "averageScore" | "position" | "totalStudents">): string {
	return createHash("sha256").update(JSON.stringify(stable({
		snapshot: r.snapshot, teacherRemark: r.teacherRemark, principalRemark: r.principalRemark,
		totalScore: r.totalScore, averageScore: r.averageScore, position: r.position, totalStudents: r.totalStudents,
	}))).digest("hex");
}

const missingOf = (s: CardSnapshot): string[] => (s.result?.missing ?? []).map(m => m.subjectName);

/*
| THE REVISION LIFECYCLE SERVICE: the only code that creates or moves a ReportCardRevision.
|  - every public method runs in ONE tenant transaction (it joins an open one), locks the card row first, appends an immutable
|    ReportCardAction and an audit event (the audit event goes to the school's outbox IN the transaction), and moves the pointers
|  - the legacy ReportCard columns are written alongside (dual-write until the contract migration): they always mirror what the
|    families may see (the released revision) or, when nothing is released, the revision being prepared
|  - released content is never edited: an amendment is a new revision based on the released one
|  - releaseApproved refuses to run unless the exclusive source lock of its class/term is held (taken first by ReportCardReleaseService, REM-010)
*/
export class ReportCardLifecycleService {
	constructor(private readonly d: Dependencies, private readonly tx: TxRunner = withTenantTransaction) {}
	private get repo() { return this.d.reportCardRevisionsRepository; }

	private async act(card: { id: string }, revision: { id: string }, a: { action: string; actor: Actor | null; now: Date; from?: string | null; to?: string | null; reason?: string | null; step?: string | null; contentHash?: string | null; releaseId?: string | null }) {
		return this.repo.appendAction({ reportCardId: card.id, revisionId: revision.id, action: a.action, step: a.step, actorId: a.actor?.userId ?? null, reason: a.reason, fromStatus: a.from, toStatus: a.to, contentHash: a.contentHash, releaseId: a.releaseId, createdAt: a.now });
	}
	private audit(action: string, actor: Actor | null, cardId: string, newValue: Record<string, unknown>) {
		return this.d.auditService.log({ userId: actor?.userId, action: `report_cards.${action}`, entity: "ReportCard", entityId: cardId, module: "report_cards", newValue, ...(actor ? {} : { metadata: { system: true } }) });
	}
	private legacyOf(rev: RevisionRow) {
		return { snapshot: rev.snapshot as never, totalScore: rev.totalScore, averageScore: rev.averageScore, position: rev.position, totalStudents: rev.totalStudents, teacherRemark: rev.teacherRemark, principalRemark: rev.principalRemark };
	}
	/** Keeps the legacy columns equal to what the school/families see: the released revision, else the one being prepared. */
	private async mirrorOpenIfNothingReleased(card: CardState | { id: string; releasedRevisionId: string | null }, rev: RevisionRow, extra: Record<string, unknown> = {}) {
		if (card.releasedRevisionId) return;
		await this.repo.updateLegacy(card.id, { ...this.legacyOf(rev), status: "draft", ...extra });
	}

	/* ── generation: create or rebuild the draft revision of one student's card ── */
	async saveDraft(input: { studentId: string; termId: string; classId: string; content: DraftContent; actor: Actor; now: Date }): Promise<SaveDraftOutcome> {
		return this.tx(async () => {
			const existing = await this.repo.slotOf(input.studentId, input.termId);
			const slot = existing ?? await this.repo.createSlot({ studentId: input.studentId, termId: input.termId, classId: input.classId });
			const slotCreated = !existing;
			await this.repo.lockCards([slot.id]);
			const card = (await this.repo.cardState(slot.id))!;
			if (card.classId && card.classId !== input.classId) throw reportCardErrors.notFound();
			const c = input.content, missing = missingOf(c.snapshot);

			if (card.openRevision) {
				const open = card.openRevision;
				if (open.status !== "draft") throw reportCardErrors.revisionLocked(open.status);
				await this.repo.updateDraft(open.id, { snapshot: c.snapshot as never, sourceFingerprint: c.sourceFingerprint, totalScore: c.totalScore, averageScore: c.averageScore, position: c.position, totalStudents: c.totalStudents, missingSubjects: missing as never });
				const rev = { ...open, ...c, snapshot: c.snapshot } as RevisionRow;
				await this.act(card, open, { action: "rebuild", actor: input.actor, now: input.now, from: "draft", to: "draft" });
				await this.mirrorOpenIfNothingReleased(card, rev, { classId: input.classId, generatedAt: input.now, generatedById: input.actor.userId });
				await this.audit("revision_rebuilt", input.actor, card.id, { revisionId: open.id, revisionNumber: open.revisionNumber });
				return { outcome: "rebuilt", cardId: card.id, revisionId: open.id, revisionNumber: open.revisionNumber, slotCreated };
			}
			if (card.releasedRevision) return { outcome: "skipped_released", cardId: card.id };
			if (isVisibleCard(card.status)) throw reportCardErrors.notBackfilled();

			const latest = await this.repo.latestRevision(card.id);
			const rev = await this.repo.createRevision({
				reportCardId: card.id, revisionNumber: (latest?.revisionNumber ?? 0) + 1, origin: "generated", basedOnRevisionId: latest?.id ?? null,
				snapshot: c.snapshot, sourceFingerprint: c.sourceFingerprint, teacherRemark: card.teacherRemark, principalRemark: card.principalRemark,
				totalScore: c.totalScore, averageScore: c.averageScore, position: c.position, totalStudents: c.totalStudents, missingSubjects: missing, createdById: input.actor.userId,
			});
			await this.repo.setPointers(card.id, { openRevisionId: rev.id });
			await this.act(card, rev, { action: "generate", actor: input.actor, now: input.now, to: "draft" });
			await this.mirrorOpenIfNothingReleased({ id: card.id, releasedRevisionId: null }, rev, { classId: input.classId, generatedAt: input.now, generatedById: input.actor.userId });
			await this.audit("revision_created", input.actor, card.id, { revisionId: rev.id, revisionNumber: rev.revisionNumber, origin: "generated" });
			return { outcome: "created", cardId: card.id, revisionId: rev.id, revisionNumber: rev.revisionNumber, slotCreated };
		});
	}

	/* ── remarks: only the revision being prepared, and only while it is a draft ── */
	async saveRemarks(input: { cardId: string; teacherRemark?: string | null; principalRemark?: string | null; actor: Actor; now: Date }) {
		return this.tx(async () => {
			await this.repo.lockCards([input.cardId]);
			const card = await this.repo.cardState(input.cardId);
			if (!card) throw reportCardErrors.notFound();
			const open = card.openRevision;
			if (!open) throw reportCardErrors.notEditable(card.status);
			if (open.status !== "draft") throw reportCardErrors.revisionLocked(open.status);
			const data: Record<string, unknown> = {};
			if (input.teacherRemark !== undefined) data.teacherRemark = input.teacherRemark;
			if (input.principalRemark !== undefined) data.principalRemark = input.principalRemark;
			await this.repo.updateDraft(open.id, data);
			await this.act(card, open, { action: "remark", actor: input.actor, now: input.now, from: "draft", to: "draft" });
			if (!card.releasedRevisionId) await this.repo.updateLegacy(card.id, data);
			return { before: { teacherRemark: open.teacherRemark, principalRemark: open.principalRemark }, after: { ...open, ...data } as RevisionRow };
		});
	}

	/* ── amendment: a new draft based on the released revision. The released one is untouched ── */
	async amend(input: { cardId: string; reason: string; actor: Actor; now: Date }) {
		const reason = requireReason(input.reason, "amend this report card");
		return this.tx(async () => {
			await this.repo.lockCards([input.cardId]);
			const card = await this.repo.cardState(input.cardId);
			if (!card) throw reportCardErrors.notFound();
			const released = card.releasedRevision;
			if (!released) throw reportCardErrors.notReleased();
			if (card.openRevision) throw reportCardErrors.openRevisionExists();
			const latest = (await this.repo.latestRevision(card.id))!;
			const rev = await this.repo.createRevision({
				reportCardId: card.id, revisionNumber: latest.revisionNumber + 1, origin: "amendment", basedOnRevisionId: released.id,
				snapshot: released.snapshot, sourceFingerprint: released.sourceFingerprint, teacherRemark: released.teacherRemark, principalRemark: released.principalRemark,
				totalScore: released.totalScore, averageScore: released.averageScore, position: released.position, totalStudents: released.totalStudents,
				missingSubjects: released.missingSubjects, amendmentReason: reason, createdById: input.actor.userId,
			});
			await this.repo.setPointers(card.id, { openRevisionId: rev.id });
			await this.act(card, rev, { action: "amend_open", actor: input.actor, now: input.now, to: "draft", reason });
			await this.audit("amendment_started", input.actor, card.id, { revisionId: rev.id, revisionNumber: rev.revisionNumber, basedOn: released.id, reason });
			return { cardId: card.id, revisionId: rev.id, revisionNumber: rev.revisionNumber };
		});
	}

	/* ── report-level review (R2.3, decisions PD-1, PD-4, G1, G2, G3) ──
	|  One review stage between submission and release. Every method: one tenant transaction, the card row locked first, the status read AFTER
	|  the lock and moved with a compare-and-set (so claim and recall of the same revision cannot both win), an append-only action and an
	|  audit event in the same transaction. Approval never releases. A returned revision is frozen history; correct() opens revision n+1. */

	/** The school's separation-of-duties switch (PD-4). Public so the release service can refuse early; releaseApproved re-checks it inside its transaction. */
	async strictSeparation(): Promise<boolean> {
		return (await preferencesOf(this.d))[STRICT_SEPARATION_SETTING] === true;
	}
	private async reviewable(cardId: string, what: string, from: string[]): Promise<{ card: CardState; open: RevisionRow }> {
		await this.repo.lockCards([cardId]);
		const card = await this.repo.cardState(cardId);
		if (!card) throw reportCardErrors.notFound();
		const open = card.openRevision;
		if (!open) throw reportCardErrors.nothingToReview();
		if (!from.includes(open.status)) throw reportCardErrors.wrongState(what, open.status);
		return { card, open };
	}

	/** draft -> submitted: freezes the content and stamps its hash. The caller has checked who may work on this class. */
	async submit(input: { cardId: string; actor: Actor; now: Date }) {
		return this.tx(async () => {
			const { card, open } = await this.reviewable(input.cardId, "submitted for review", ["draft"]);
			const snap = open.snapshot as { result?: unknown } | null;
			if (!snap || typeof snap !== "object" || !snap.result) throw reportCardErrors.noContent();
			assertMove("draft", "submitted");
			const contentHash = contentHashOf(open);
			if (!(await this.repo.move(open.id, "draft", { status: "submitted", contentHash, submittedAt: input.now, submittedById: input.actor.userId }))) throw reportCardErrors.wrongState("submitted for review", "changed");
			await this.act(card, open, { action: "submit", actor: input.actor, now: input.now, from: "draft", to: "submitted", step: REVIEW_STEP, contentHash });
			await this.audit("submitted", input.actor, card.id, { revisionId: open.id, revisionNumber: open.revisionNumber, contentHash });
			return { cardId: card.id, revisionId: open.id, revisionNumber: open.revisionNumber, contentHash };
		});
	}

	/** submitted -> under_review: the reviewer takes it. Under strict separation the submitter cannot. */
	async claim(input: { cardId: string; actor: Actor; access: Access; now: Date }) {
		assertMayReview(input.access, "review report cards");
		return this.tx(async () => {
			const { card, open } = await this.reviewable(input.cardId, "claimed", ["submitted"]);
			const strict = await this.strictSeparation();
			assertSeparation(strict, open.submittedById, input.actor.userId, "review report cards");
			assertMove("submitted", "under_review");
			if (!(await this.repo.move(open.id, "submitted", { status: "under_review" }))) throw reportCardErrors.wrongState("claimed", "changed");
			await this.act(card, open, { action: "claim", actor: input.actor, now: input.now, from: "submitted", to: "under_review", step: REVIEW_STEP, contentHash: open.contentHash });
			await this.audit("claimed", input.actor, card.id, { revisionId: open.id, revisionNumber: open.revisionNumber, separationOfDuties: isSelfReview(open.submittedById, input.actor.userId) ? "self_review" : "independent" });
			return { cardId: card.id, revisionId: open.id };
		});
	}

	/** under_review -> approved, by the reviewer who claimed it. Not a release. A self-approval (allowed by default) is flagged in the audit event. */
	async approve(input: { cardId: string; actor: Actor; access: Access; now: Date }) {
		assertMayReview(input.access, "approve report cards");
		return this.tx(async () => {
			const { card, open } = await this.reviewable(input.cardId, "approved", ["under_review"]);
			const actions = await this.repo.actionsOf(open.id);
			if (claimerOf(actions) !== input.actor.userId) throw reportCardErrors.notClaimer();
			const strict = await this.strictSeparation();
			assertSeparation(strict, open.submittedById, input.actor.userId, "approve report cards");
			assertMove("under_review", "approved");
			if (!(await this.repo.move(open.id, "under_review", { status: "approved", approvedAt: input.now, approvedById: input.actor.userId }))) throw reportCardErrors.wrongState("approved", "changed");
			await this.act(card, open, { action: "approve", actor: input.actor, now: input.now, from: "under_review", to: "approved", step: REVIEW_STEP, contentHash: open.contentHash });
			const self = isSelfReview(open.submittedById, input.actor.userId);
			await this.audit("approved", input.actor, card.id, { revisionId: open.id, revisionNumber: open.revisionNumber, contentHash: open.contentHash, separationOfDuties: self ? "self_approval" : "independent" });
			return { cardId: card.id, revisionId: open.id, selfApproval: self };
		});
	}

	/** submitted, under_review or APPROVED (not yet released) -> returned, with a reason. Any effective approval is cancelled by an appended invalidate; the approval itself, its stamps and the content stay as they were. The card has no open revision until correct(). */
	async returnForCorrection(input: { cardId: string; reason: string; actor: Actor; access: Access; now: Date; from?: ReadonlyArray<"submitted" | "under_review" | "approved"> }) {
		assertMayReview(input.access, "return report cards");
		const reason = requireReason(input.reason, "return this report card");
		return this.tx(async () => {
			const { card, open } = await this.reviewable(input.cardId, "returned", [...(input.from ?? ["submitted", "under_review", "approved"])]);
			const actions = await this.repo.actionsOf(open.id);
			if (open.status === "under_review" && claimerOf(actions) !== input.actor.userId) throw reportCardErrors.notClaimer();
			assertMove(open.status, "returned");
			if (!(await this.repo.move(open.id, open.status, { status: "returned" }))) throw reportCardErrors.wrongState("returned", "changed");
			const cancelled: string[] = [];
			for (const approval of effectiveApprovals(actions)) {
				await this.repo.appendAction({ reportCardId: card.id, revisionId: open.id, action: "invalidate", step: REVIEW_STEP, actorId: input.actor.userId, reason, refersToActionId: approval.id, contentHash: open.contentHash, createdAt: input.now });
				cancelled.push(approval.id);
			}
			await this.act(card, open, { action: "return", actor: input.actor, now: input.now, from: open.status, to: "returned", step: REVIEW_STEP, reason, contentHash: open.contentHash });
			await this.repo.setPointers(card.id, { openRevisionId: null });
			await this.audit("returned", input.actor, card.id, { revisionId: open.id, revisionNumber: open.revisionNumber, reason, fromStatus: open.status, invalidated: cancelled });
			return { cardId: card.id, revisionId: open.id, invalidated: cancelled.length };
		});
	}

	/** The effective reviewer of an under_review revision changes. Needs the review-management permission (never implied by report_cards.review), a reason and an eligible target. Appends a reassign action and a paired claim by the new reviewer; the earlier claim stays. */
	async reassign(input: { cardId: string; actor: Actor; access: Access; target: { userId: string; access: Access }; reason: string; now: Date }) {
		assertMayManageReviews(input.access, "reassign report card reviews");
		const reason = requireReason(input.reason, "reassign this review");
		return this.tx(async () => {
			const { card, open } = await this.reviewable(input.cardId, "reassigned", ["under_review"]);
			const actions = await this.repo.actionsOf(open.id);
			const current = effectiveClaim(actions);
			if (!current) throw reportCardErrors.wrongState("reassigned", open.status);
			if (current.actorId === input.target.userId) throw reportCardErrors.sameReviewer();
			const strict = await this.strictSeparation();
			const why = reviewerIneligibleReason(input.target, strict, open.submittedById);
			if (why) throw reportCardErrors.reviewerIneligible(why);
			const reassignId = await this.repo.appendAction({ reportCardId: card.id, revisionId: open.id, action: "reassign", step: REVIEW_STEP, actorId: input.actor.userId, reason, fromStatus: "under_review", toStatus: "under_review", refersToActionId: current.id, contentHash: open.contentHash, createdAt: input.now });
			const claimId = await this.repo.appendAction({ reportCardId: card.id, revisionId: open.id, action: "claim", step: REVIEW_STEP, actorId: input.target.userId, fromStatus: "under_review", toStatus: "under_review", refersToActionId: reassignId, contentHash: open.contentHash, createdAt: input.now });
			await this.audit("reassigned", input.actor, card.id, { revisionId: open.id, revisionNumber: open.revisionNumber, from: current.actorId, to: input.target.userId, reason, reassignActionId: reassignId, claimActionId: claimId });
			return { cardId: card.id, revisionId: open.id, from: current.actorId, to: input.target.userId };
		});
	}

	/** After a return: opens revision n+1 (origin correction, based on the returned one) as a draft. The returned revision is not touched. */
	async correct(input: { cardId: string; actor: Actor; now: Date }) {
		return this.tx(async () => {
			await this.repo.lockCards([input.cardId]);
			const card = await this.repo.cardState(input.cardId);
			if (!card) throw reportCardErrors.notFound();
			if (card.openRevision) throw reportCardErrors.openRevisionExists();
			const latest = await this.repo.latestRevision(card.id);
			if (!latest || latest.status !== "returned") throw reportCardErrors.notReturned();
			const rev = await this.repo.createRevision({
				reportCardId: card.id, revisionNumber: latest.revisionNumber + 1, origin: "correction", basedOnRevisionId: latest.id,
				snapshot: latest.snapshot, sourceFingerprint: latest.sourceFingerprint, teacherRemark: latest.teacherRemark, principalRemark: latest.principalRemark,
				totalScore: latest.totalScore, averageScore: latest.averageScore, position: latest.position, totalStudents: latest.totalStudents,
				missingSubjects: latest.missingSubjects, amendmentReason: latest.amendmentReason, createdById: input.actor.userId,
			});
			await this.repo.setPointers(card.id, { openRevisionId: rev.id });
			await this.act(card, rev, { action: "correct_open", actor: input.actor, now: input.now, to: "draft", step: REVIEW_STEP });
			await this.mirrorOpenIfNothingReleased(card, rev);
			await this.audit("correction_started", input.actor, card.id, { revisionId: rev.id, revisionNumber: rev.revisionNumber, basedOn: latest.id });
			return { cardId: card.id, revisionId: rev.id, revisionNumber: rev.revisionNumber, basedOnRevisionId: latest.id };
		});
	}

	/** submitted -> draft, by the submitter, only while nobody has claimed it. */
	async recall(input: { cardId: string; actor: Actor; now: Date }) {
		return this.tx(async () => {
			await this.repo.lockCards([input.cardId]);
			const card = await this.repo.cardState(input.cardId);
			if (!card) throw reportCardErrors.notFound();
			const open = card.openRevision;
			if (!open) throw reportCardErrors.nothingToReview();
			if (open.status === "under_review") throw reportCardErrors.alreadyClaimed();
			if (open.status !== "submitted") throw reportCardErrors.wrongState("taken back", open.status);
			if (open.submittedById !== input.actor.userId) throw reportCardErrors.notSubmitter();
			assertMove("submitted", "draft");
			if (!(await this.repo.move(open.id, "submitted", { status: "draft", contentHash: null }))) throw reportCardErrors.alreadyClaimed();
			await this.act(card, open, { action: "recall", actor: input.actor, now: input.now, from: "submitted", to: "draft", step: REVIEW_STEP });
			await this.audit("recalled", input.actor, card.id, { revisionId: open.id, revisionNumber: open.revisionNumber });
			return { cardId: card.id, revisionId: open.id };
		});
	}

	/** A message on the review record (staff only). No status change. An explicit ALL-scope reviewer or the submitter may write; that is decided BEFORE any state or existence answer, so nobody else learns whether the card exists or what state it is in. */
	async clarify(input: { cardId: string; message: string; actor: Actor; access: Access; now: Date }) {
		const message = cleanClarification(input.message);
		return this.tx(async () => {
			await this.repo.lockCards([input.cardId]);
			const found = await this.repo.cardState(input.cardId);
			const current = found?.openRevision ?? null;
			const mayWrite = mayReview(input.access) || (current ? current.submittedById === input.actor.userId : await this.repo.hasSubmitted(input.cardId, input.actor.userId));
			if (!mayWrite) throw reportCardErrors.notAllowed("write on this review");
			if (!found) throw reportCardErrors.notFound();
			if (!current) throw reportCardErrors.nothingToReview();
			if (current.status !== "submitted" && current.status !== "under_review") throw reportCardErrors.wrongState("discussed", current.status);
			const card = found, open = current;
			const id = await this.act(card, open, { action: "clarify", actor: input.actor, now: input.now, from: open.status, to: open.status, step: REVIEW_STEP, reason: message });
			await this.audit("clarification", input.actor, card.id, { revisionId: open.id, revisionNumber: open.revisionNumber, actionId: id, length: message.length });
			return { cardId: card.id, revisionId: open.id, actionId: id };
		});
	}

	/* ── withdrawal: the released revision is taken back. History is kept; the report is no longer current; editing can continue in a NEW draft ── */
	async withdraw(input: { cardId: string; reason: string; actor: Actor | null; now: Date; trigger?: string }) {
		const reason = requireReason(input.reason, "take this report card back");
		return this.tx(async () => {
			await this.repo.lockCards([input.cardId]);
			const card = await this.repo.cardState(input.cardId);
			if (!card) throw reportCardErrors.notFound();
			const released = card.releasedRevision;
			if (!released) throw reportCardErrors.notReleased();
			assertMove("released", "withdrawn");
			const moved = await this.repo.move(released.id, "released", { status: "withdrawn", withdrawnAt: input.now, withdrawnById: input.actor?.userId ?? null, withdrawReason: reason });
			if (!moved) throw reportCardErrors.notReleased();
			await this.repo.setPointers(card.id, { releasedRevisionId: null });
			await this.act(card, released, { action: "withdraw", actor: input.actor, now: input.now, from: "released", to: "withdrawn", reason, step: input.trigger ?? null });

			let open = card.openRevision;
			if (!open) {
				const latest = (await this.repo.latestRevision(card.id))!;
				open = await this.repo.createRevision({
					reportCardId: card.id, revisionNumber: latest.revisionNumber + 1, origin: "correction", basedOnRevisionId: released.id,
					snapshot: released.snapshot, sourceFingerprint: released.sourceFingerprint, teacherRemark: released.teacherRemark, principalRemark: released.principalRemark,
					totalScore: released.totalScore, averageScore: released.averageScore, position: released.position, totalStudents: released.totalStudents,
					missingSubjects: released.missingSubjects, createdById: input.actor?.userId ?? null,
				});
				await this.repo.setPointers(card.id, { openRevisionId: open.id });
				await this.act(card, open, { action: "amend_open", actor: input.actor, now: input.now, to: "draft", step: "reopened_after_withdrawal", reason });
			}
			await this.repo.updateLegacy(card.id, { ...this.legacyOf(open), status: "draft", publishedAt: null, publishedById: null, unpublishReason: reason });
			await this.audit("withdrawn", input.actor, card.id, { revisionId: released.id, reopenedAs: open.id, reason, trigger: input.trigger ?? "manual" });
			return { cardId: card.id, withdrawnRevisionId: released.id, openRevisionId: open.id };
		});
	}

	/* ── release: approved -> released for the cards of ONE class/term that passed the all-required check ──
	|  The only way a revision becomes visible to families. Inside the transaction, after the card rows are locked, it re-checks everything the release
	|  depends on: the revision is still approved, an approval is still in force (no invalidate refers to it), its content still matches the frozen hash,
	|  and, when the school enforces strict separation, the releaser is not the submitter. Any failure throws and the whole class/term rolls back.
	|  The release action is written by the real publisher; the approval and submission actions of the review stay as they are. The previous released
	|  revision of a card (amendments, corrections) becomes superseded first. */
	async releaseApproved(input: { classId: string; termId: string; items: Array<{ cardId: string; missingOverride: string[] | null }>; actor: Actor; now: Date; readiness: Record<string, unknown>; frozen?: { templateVersionId: string; brandingSnapshotId: string } | null }) {
		return this.tx(async () => {
			if (!(await this.repo.holdsReleaseLock(input.classId, input.termId))) throw reportCardErrors.sourceLockMissing(input.classId, input.termId);
			const ids = input.items.map(i => i.cardId);
			await this.repo.lockCards(ids);
			const strict = await this.strictSeparation();
			const verified: Array<{ item: typeof input.items[number]; card: CardState; open: RevisionRow; hash: string; selfRelease: boolean }> = [];
			for (const item of [...input.items].sort((a, b) => a.cardId.localeCompare(b.cardId))) {
				const card = await this.repo.cardState(item.cardId);
				const open = card?.openRevision;
				if (!card || !open) throw reportCardErrors.notApproved("not open", "This report card has no approved revision to release");
				if (open.status !== "approved") throw reportCardErrors.notApproved(open.status);
				assertMove("approved", "released");
				if (!effectiveApprovals(await this.repo.actionsOf(open.id)).length) throw reportCardErrors.notApproved("approved", "The approval of this report card is no longer in force. It must be reviewed and approved again");
				const hash = contentHashOf(open);
				if (open.contentHash !== hash) throw reportCardErrors.notApproved("approved", "The content of this report card no longer matches what was approved");
				assertSeparation(strict, open.submittedById, input.actor.userId, "release report cards");
				verified.push({ item, card, open, hash, selfRelease: isSelfReview(open.submittedById, input.actor.userId) });
			}
			const releaseId = await this.repo.createRelease({ classId: input.classId, termId: input.termId, actorId: input.actor.userId, readiness: { ...input.readiness, strictSeparation: strict }, createdAt: input.now });
			const out: Array<{ cardId: string; revisionId: string; revisionNumber: number; origin: string; supersededRevisionId: string | null; previous: RevisionRow | null; released: RevisionRow }> = [];
			for (const { item, card, open, hash, selfRelease } of verified) {
				const previous = card.releasedRevision;
				if (previous) {
					assertMove("released", "superseded");
					if (!(await this.repo.move(previous.id, "released", { status: "superseded", supersededAt: input.now }))) throw reportCardErrors.notReleased();
					await this.act(card, previous, { action: "supersede", actor: input.actor, now: input.now, from: "released", to: "superseded", releaseId });
				}
				if (!(await this.repo.move(open.id, "approved", { status: "released", releasedAt: input.now, releasedById: input.actor.userId, releaseId, ...(input.frozen ?? {}) }))) throw reportCardErrors.notApproved("changed");
				await this.repo.setPointers(card.id, { releasedRevisionId: open.id, openRevisionId: null });
				await this.act(card, open, { action: "release", actor: input.actor, now: input.now, from: "approved", to: "released", releaseId, contentHash: hash, reason: item.missingOverride ? `Released with unpublished subjects: ${item.missingOverride.join(", ")}` : null });
				await this.repo.updateLegacy(card.id, { ...this.legacyOf(open), status: "published", publishedAt: input.now, publishedById: input.actor.userId, unpublishReason: null });
				out.push({ cardId: card.id, revisionId: open.id, revisionNumber: open.revisionNumber, origin: open.origin, supersededRevisionId: previous?.id ?? null, previous, released: open });
				if (selfRelease) await this.audit("self_release", input.actor, card.id, { revisionId: open.id, revisionNumber: open.revisionNumber, releaseId, separationOfDuties: "self_release", strictSeparation: strict });
			}
			await this.d.auditService.log({
				userId: input.actor.userId, action: "report_cards.revisions_released", entity: "ReportRelease", entityId: releaseId, module: "report_cards",
				newValue: { releaseId, classId: input.classId, termId: input.termId, policy: "all_required", cards: out.length, revisions: out.slice(0, 100).map(o => o.revisionId), approvedOnly: true, strictSeparation: strict, selfReleased: verified.filter(v => v.selfRelease).map(v => v.card.id).slice(0, 100) },
			});
			return { releaseId, released: out };
		});
	}

	/* ── PD-17: other students' positions changed after an amendment. Their released revisions stay as they are;
	|  a new draft revision (origin correction) carries the new position and goes out through the normal release. ── */
	async createPositionDrafts(input: { classId: string; termId: string; positions: Map<string, { position: number | null; outOf: number }>; excludeCardIds: string[]; actor: Actor; now: Date }) {
		return this.tx(async () => {
			const cards = (await this.repo.cardStates({ classId: input.classId, termId: input.termId, releasedRevisionId: { not: null }, id: { notIn: input.excludeCardIds } }))
				.filter(c => c.releasedRevision && input.positions.has(c.studentId));
			await this.repo.lockCards(cards.map(c => c.id));
			const created: string[] = [];
			const updated: string[] = [];
			const blocked: { cardId: string; studentId: string; status: string }[] = [];
			const withPosition = (snapshot: unknown, to: { position: number | null; outOf: number }) => {
				const snap = JSON.parse(JSON.stringify(snapshot)) as CardSnapshot;
				if (snap.result) { snap.result.position = to.position; snap.result.outOf = to.outOf; }
				return snap;
			};
			for (const stub of cards) {
				const card = (await this.repo.cardState(stub.id))!;
				const rel = card.releasedRevision!;
				const open = card.openRevision;
				const now = input.positions.get(card.studentId)!;
				const outOf = now.outOf || null;
				const current = open ?? rel;
				if (current.position === now.position && current.totalStudents === outOf) continue;
				if (!open) {
					const latest = (await this.repo.latestRevision(card.id))!;
					const rev = await this.repo.createRevision({
						reportCardId: card.id, revisionNumber: latest.revisionNumber + 1, origin: "correction", basedOnRevisionId: rel.id,
						snapshot: withPosition(rel.snapshot, now), sourceFingerprint: rel.sourceFingerprint, teacherRemark: rel.teacherRemark, principalRemark: rel.principalRemark,
						totalScore: rel.totalScore, averageScore: rel.averageScore, position: now.position, totalStudents: outOf, missingSubjects: rel.missingSubjects, createdById: input.actor.userId,
					});
					await this.repo.setPointers(card.id, { openRevisionId: rev.id });
					await this.act(card, rev, { action: "amend_open", actor: input.actor, now: input.now, to: "draft", step: "class_positions_recalculated", reason: "Class positions changed after an amendment" });
					created.push(rev.id);
				} else if (open.status === "draft") {
					await this.repo.updateDraft(open.id, { snapshot: withPosition(open.snapshot, now) as never, position: now.position, totalStudents: outOf });
					await this.act(card, open, { action: "rebuild", actor: input.actor, now: input.now, from: "draft", to: "draft", step: "class_positions_recalculated", reason: "Class positions changed after an amendment" });
					updated.push(open.id);
				} else {
					blocked.push({ cardId: card.id, studentId: card.studentId, status: open.status });
				}
			}
			if (created.length || updated.length) await this.d.auditService.log({
				userId: input.actor.userId, action: "report_cards.position_revisions_created", entity: "ReportCard", module: "report_cards",
				newValue: { classId: input.classId, termId: input.termId, revisions: created.slice(0, 100), updatedDrafts: updated.slice(0, 100), count: created.length, updated: updated.length },
			});
			return { created, updated, blocked };
		});
	}

	/* ── PD-10: a source mark sheet of a class/term was reopened ── */
	async onSourceReopened(input: { classId: string; termId: string; actor: Actor; reason: string | null; subject?: string; now?: Date }) {
		const now = input.now ?? new Date();
		return this.tx(async () => {
			const stored = await this.repo.reopenPolicy();
			const policy: ReopenPolicy = (REOPEN_POLICIES as readonly string[]).includes(stored ?? "") ? stored as ReopenPolicy : DEFAULT_REOPEN_POLICY;
			const cards = await this.repo.cardStates({ classId: input.classId, termId: input.termId, releasedRevisionId: { not: null } });
			const ids = cards.map(c => c.id);
			const withdrawn: string[] = [];
			if (policy === "withdraw") {
				for (const c of cards) {
					const reason = `Source mark sheet reopened${input.subject ? ` (${input.subject})` : ""}${input.reason ? `: ${input.reason}` : ""}`;
					await this.withdraw({ cardId: c.id, reason, actor: input.actor, now, trigger: "source_reopened" });
					withdrawn.push(c.id);
				}
			}
			if (ids.length) await this.d.auditService.log({
				userId: input.actor.userId, action: "report_cards.source_reopened", entity: "ReportCard", module: "report_cards",
				newValue: { classId: input.classId, termId: input.termId, policy, affected: ids.length, withdrawn: withdrawn.length, ids: ids.slice(0, 100), subject: input.subject ?? null },
			});
			return { policy, affected: ids, withdrawn };
		});
	}
}
