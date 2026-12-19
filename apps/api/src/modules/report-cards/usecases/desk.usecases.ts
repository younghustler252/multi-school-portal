import type { Access } from "../../../foundation/access.service";
import { buildPaginationMeta } from "../../../shared/utils/pagination";
import type { ReportCardBuilder } from "../services/report-card-builder.service";
import type { ReportCardsRepository } from "../repositories/report-cards.repository";
import { ATTENTION_COLUMNS, Attention, DeskCtx, DeskRowRecord, DeskRepository, DeskStage, ScopeClass } from "../repositories/desk.repository";
import { CARD_INCLUDE, snapshotOf } from "../repositories/card-table";
import { cardsViewWhere, deskClassesWhere } from "../services/report-card-scope";
import { staleness } from "../domain/report-card.policy";
import { assignmentHistory, claimerOf, effectiveApprovals, mayManageReviews, mayReview, assertMayReview } from "../domain/review-policy";
import { reportCardErrors } from "../domain/report-cards.errors";
import { DeskOverviewQueryType, DeskQueueQueryType } from "../dtos/report-card.dto";

interface Dependencies { deskRepository: DeskRepository; reportCardsRepository: ReportCardsRepository; reportCardBuilder: ReportCardBuilder }

/*
|--------------------------------------------------------------------------
| REPORT CARDS DESK READ MODEL (R2.3 piece 5). Read only: nothing here writes, moves a state or calls a mutating service method.
|
| STAGE of a card for a term (exactly one per card, so the counts add up to the total):
|   open revision exists        -> its status: draft, submitted, under_review or approved
|   else latest revision returned -> returned (waiting for a correction; the returned revision is history)
|   else a released revision    -> published
|   else (no slot, no revision, withdrawn or discarded) -> expected (a student on the class list with nothing in progress)
| A published card with an amendment or correction in preparation shows the stage of that open revision; hasReleased says families still see a version.
| READY FOR PUBLICATION = stage approved AND an approval that no invalidate refers to AND sources not stale AND no required subject missing. A subset of approved.
|
| ATTENTION INDICATORS (never time based: there is no due date, SLA or overdue anywhere):
|   returned_awaiting_correction   stage returned
|   submitted_awaiting_claim       stage submitted (a claim moves it to under_review)
|   under_review                   stage under_review
|   stale_source                   an open revision whose recorded source fingerprint differs from the class's sources now (same rule as the card's stale flag)
|   incomplete_required_content    an open revision whose missingSubjects is not empty
|   approved_awaiting_release      stage approved with an effective approval
| stale_source and incomplete_required_content can combine with a stage; the others equal a stage. Indicator counts overlap by design.
|
| SCOPE: STAFF only, through report_cards.view: ALL, BRANCH (classes of their branches), ASSIGNED (classes they lead). OWN/families and everyone else: 403.
| BRANCH or ASSIGNED view never grants review or release. Reviewer identity, submitter and the reviewer filter need the explicit ALL review grant (mayReview).
| Every id in a filter is checked against the classes the caller may see; an id outside it answers 404 exactly like an id that does not exist.
|--------------------------------------------------------------------------
*/
const nameOf = (first: string, last: string) => `${first} ${last}`.trim();
const FINGERPRINT_BATCH = 5;

interface Resolved { ctx: DeskCtx; term: { id: string; name: string; session: string }; scopeClasses: ScopeClass[]; reviewable: boolean }

async function resolve(d: Dependencies, query: DeskOverviewQueryType, access: Access): Promise<Resolved> {
	const classWhere = deskClassesWhere(access);
	if (!classWhere) throw reportCardErrors.cannotSee();
	const repo = d.deskRepository;
	const termId = query.termId ?? await repo.currentTermId();
	if (!termId) throw reportCardErrors.termNotFound();
	const term = await repo.term(termId);
	if (!term) throw reportCardErrors.filterNotFound("Term");

	const scopeClasses = await repo.classesWhere(classWhere);
	const reviewable = mayReview(access);
	if (query.branchId && !scopeClasses.some(c => c.branchId === query.branchId)) throw reportCardErrors.filterNotFound("Branch");
	if (query.classId && !scopeClasses.some(c => c.id === query.classId)) throw reportCardErrors.classNotFound();
	if (query.teacherId && !scopeClasses.some(c => c.classTeacherId === query.teacherId)) throw reportCardErrors.filterNotFound("Teacher");
	if (query.reviewerId) {
		if (!reviewable) throw reportCardErrors.notAllowed("filter by reviewer");
		if (!(await repo.isStaffUser(query.reviewerId))) throw reportCardErrors.filterNotFound("Reviewer");
	}
	const filtered = scopeClasses.filter(c => (!query.branchId || c.branchId === query.branchId) && (!query.classId || c.id === query.classId) && (!query.teacherId || c.classTeacherId === query.teacherId));
	const unfiltered = !query.branchId && !query.classId && !query.teacherId;
	const classIds = access.scopeOf("report_cards.view") === "ALL" && unfiltered ? null : filtered.map(c => c.id);

	const open = classIds && classIds.length === 0 ? [] : await repo.openFingerprints(term.id, classIds);
	const staleCardIds: string[] = [];
	const byClass = new Map<string, typeof open>();
	for (const o of open) byClass.set(o.classId, [...(byClass.get(o.classId) ?? []), o]);
	const classes = [...byClass.keys()];
	for (let i = 0; i < classes.length; i += FINGERPRINT_BATCH) {
		await Promise.all(classes.slice(i, i + FINGERPRINT_BATCH).map(async classId => {
			const now = await d.reportCardBuilder.currentFingerprint(classId, term.id);
			for (const o of byClass.get(classId)!) if (staleness({ fingerprint: o.fingerprint } as never, now).stale) staleCardIds.push(o.cardId);
		}));
	}
	return { ctx: { termId: term.id, classIds, staleCardIds, reviewerId: query.reviewerId ?? null }, term: { id: term.id, name: term.name, session: term.session.name }, scopeClasses, reviewable };
}

/* ── GET /report-cards/desk/overview ── */
export class DeskOverviewUseCase {
	constructor(private readonly d: Dependencies) {}

	async execute(query: DeskOverviewQueryType, access: Access) {
		const r = await resolve(this.d, query, access);
		const repo = this.d.deskRepository;
		const [counts, branchNames, teacherNames, reviewers] = await Promise.all([
			r.ctx.classIds && r.ctx.classIds.length === 0 ? emptyCounts(repo, r.ctx) : repo.counts(r.ctx),
			repo.branchNames([...new Set(r.scopeClasses.map(c => c.branchId).filter((x): x is string => !!x))]),
			repo.staffNames([...new Set(r.scopeClasses.map(c => c.classTeacherId).filter((x): x is string => !!x))]),
			r.reviewable ? repo.reviewers(r.ctx) : Promise.resolve(null),
		]);
		const reviewerNames = reviewers ? await repo.userNames(reviewers.map(x => x.userId)) : null;
		return {
			term: r.term,
			scope: access.scopeOf("report_cards.view"),
			counts: { total: counts.total, byStage: counts.byStage, readyForPublication: counts.readyForPublication, attention: counts.attention },
			filterOptions: {
				branches: [...branchNames].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
				classes: r.scopeClasses.map(c => ({ id: c.id, name: c.name, branchId: c.branchId })),
				teachers: [...teacherNames].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
				...(reviewers ? { reviewers: reviewers.map(x => ({ userId: x.userId, name: reviewerNames!.get(x.userId) ?? null, count: x.count })) } : {}),
			},
			can: { review: r.reviewable, reassign: mayManageReviews(access), publish: access.can("report_cards.publish") },
		};
	}
}
const emptyCounts = async (repo: DeskRepository, ctx: DeskCtx) => repo.counts({ ...ctx, classIds: [] });

/* ── GET /report-cards/desk/queue ── */
export class DeskQueueUseCase {
	constructor(private readonly d: Dependencies) {}

	async execute(query: DeskQueueQueryType, access: Access) {
		const r = await resolve(this.d, query, access);
		const repo = this.d.deskRepository;
		const ready = query.status === "ready_for_publication";
		const stage = (!query.status ? null : ready ? "approved" : query.status) as DeskStage | null;
		const { total, rows } = r.ctx.classIds && r.ctx.classIds.length === 0
			? { total: 0, rows: [] as DeskRowRecord[] }
			: await repo.rows(r.ctx, { stage, ready, attention: query.attention ?? null, page: query.page, limit: query.limit });
		const names = r.reviewable ? await repo.userNames(rows.map(x => x.reviewerId).filter((x): x is string => !!x)) : new Map<string, string>();
		return {
			data: rows.map(x => ({
				key: x.cardId ?? `expected:${x.studentId}`, cardId: x.cardId, stage: x.stage, readyForPublication: x.ready, hasReleased: x.hasReleased,
				student: { id: x.studentId, name: nameOf(x.studentFirst, x.studentLast), admissionNumber: x.admissionNumber },
				class: x.classId ? { id: x.classId, name: x.className, branchId: x.branchId } : null,
				revision: x.revisionNumber === null ? null : { number: x.revisionNumber, submittedAt: x.submittedAt },
				missingSubjects: x.missingCount, attention: x.attention,
				...(r.reviewable ? { reviewer: x.reviewerId ? { userId: x.reviewerId, name: names.get(x.reviewerId) ?? null } : null } : {}),
			})),
			meta: buildPaginationMeta(total, query.page, query.limit),
		};
	}
}

/* ── GET /report-cards/:id/review/workspace ── */
export class ReviewWorkspaceUseCase {
	constructor(private readonly d: Dependencies) {}

	async execute(id: string, access: Access) {
		if (access.persona !== "STAFF") throw reportCardErrors.notFound();
		const card = await this.d.reportCardsRepository.cards.findFirst({ where: { AND: [{ id }, cardsViewWhere(access, { requireReleased: false })] } as never, include: CARD_INCLUDE });
		if (!card) throw reportCardErrors.notFound();
		assertMayReview(access, "open the review workspace");

		const repo = this.d.deskRepository;
		const [revisions, actions] = await Promise.all([repo.revisionsOf(card.id), repo.actionsOfCard(card.id)]);
		const open = revisions.find(r => r.id === card.openRevisionId) ?? null;
		const latest = revisions[revisions.length - 1] ?? null;
		const current = open ?? (latest && latest.status === "returned" ? latest : null);
		const names = await repo.userNames([...actions.map(a => a.actorId), ...revisions.map(r => r.submittedById)].filter((x): x is string => !!x));
		const actor = (userId: string | null) => userId ? { userId, name: names.get(userId) ?? null } : null;
		const number = new Map(revisions.map(r => [r.id, r.revisionNumber]));

		const snap = current ? snapshotOf({ snapshot: current.snapshot }) : null;
		const now = current && open && card.classId ? await this.d.reportCardBuilder.currentFingerprint(card.classId, card.termId) : null;
		const st = open && now && open.sourceFingerprint.length > 0 ? staleness({ fingerprint: open.sourceFingerprint } as never, now) : { stale: false, reason: null };
		const missing = snap?.result.missing.map(m => m.subjectName) ?? (Array.isArray(current?.missingSubjects) ? (current!.missingSubjects as Array<{ subjectName?: string }>).map(m => m.subjectName ?? "") : []);
		const openActions = open ? actions.filter(a => a.revisionId === open.id) : [];
		const approvals = effectiveApprovals(openActions);
		const reviewActions = openActions.map(a => ({ id: a.id, action: a.action, actorId: a.actorId, refersToActionId: a.refersToActionId, createdAt: a.createdAt }));
		const claimer = open ? claimerOf(reviewActions) : null;
		const blockers: Array<{ code: string; message: string }> = [];
		if (open && st.stale) blockers.push({ code: "stale_source", message: st.reason ?? "The source data changed after this report card was made" });
		if (open && missing.length) blockers.push({ code: "incomplete_required_content", message: `Not published yet: ${missing.join(", ")}` });
		const attention: Attention[] = [];
		const status = open?.status ?? (current ? "returned" : null);
		if (status === "returned") attention.push("returned_awaiting_correction");
		if (status === "submitted") attention.push("submitted_awaiting_claim");
		if (status === "under_review") attention.push("under_review");
		if (open && st.stale) attention.push("stale_source");
		if (open && missing.length) attention.push("incomplete_required_content");
		if (status === "approved" && approvals.length) attention.push("approved_awaiting_release");
		const ready = status === "approved" && approvals.length > 0 && !st.stale && missing.length === 0;

		const released = revisions.filter(r => r.releasedAt && (r.status === "released" || r.status === "superseded"));
		return {
			card: {
				id: card.id, student: { id: card.student.id, name: nameOf(card.student.firstName, card.student.lastName), admissionNumber: card.student.admissionNumber },
				class: card.class ? { id: card.class.id, name: card.class.name } : null, term: { id: card.term.id, name: card.term.name, session: card.term.session.name },
			},
			current: current ? {
				revisionId: current.id, number: current.revisionNumber, status: current.status, origin: current.origin,
				basedOnNumber: current.basedOnRevisionId ? number.get(current.basedOnRevisionId) ?? null : null,
				content: {
					snapshot: current.snapshot, teacherRemark: current.teacherRemark, principalRemark: current.principalRemark, totalScore: current.totalScore, averageScore: current.averageScore,
					position: current.position, outOf: current.totalStudents, missingSubjects: missing, incompleteOverride: current.incompleteOverride, contentHash: current.contentHash,
				},
				submittedAt: current.submittedAt, submittedBy: actor(current.submittedById), amendmentReason: current.amendmentReason,
			} : null,
			readiness: { stale: st.stale, staleReason: st.reason, missingSubjects: missing, blockers, readyForPublication: ready },
			workflow: {
				status, attention,
				reviewer: actor(claimer),
				assignments: open ? assignmentHistory(reviewActions).map(a => ({ actionId: a.actionId, reviewer: actor(a.reviewerId), via: a.via })) : [],
				approvalEffective: approvals.length > 0,
				approvals: approvals.map(a => ({ actionId: a.id, by: actor(a.actorId), at: a.createdAt })),
			},
			actions: actions.map(a => ({
				id: a.id, revisionNumber: number.get(a.revisionId) ?? null, action: a.action, step: a.step, actor: actor(a.actorId), reason: a.reason,
				fromStatus: a.fromStatus, toStatus: a.toStatus, refersToActionId: a.refersToActionId, at: a.createdAt,
			})),
			released: {
				current: released.find(r => r.status === "released") ? { number: released.find(r => r.status === "released")!.revisionNumber, releasedAt: released.find(r => r.status === "released")!.releasedAt } : null,
				history: released.map(r => ({ number: r.revisionNumber, status: r.status, origin: r.origin, releasedAt: r.releasedAt, supersededAt: (r as any).supersededAt ?? null, amendmentReason: r.amendmentReason })),
			},
			can: { review: true, reassign: mayManageReviews(access), release: access.can("report_cards.publish") },
		};
	}
}

export { ATTENTION_COLUMNS };
