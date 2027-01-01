import type { Access, AccessService } from "../../../foundation/access.service";
import type { ReportCardLifecycleService } from "../services/report-card-lifecycle.service";
import type { ReportCardRevisionsRepository } from "../repositories/report-card-revisions.repository";
import type { ReportCardsRepository } from "../repositories/report-cards.repository";
import { CARD_INCLUDE } from "../repositories/card-table";
import { cardsViewWhere, mayWorkOnClass } from "../services/report-card-scope";
import { assertMayManageReviews, mayReview } from "../domain/review-policy";
import { reportCardErrors } from "../domain/report-cards.errors";
import type { ClarifyReviewDtoType, ReassignReviewDtoType, ReviewReturnDtoType } from "../dtos/report-card.dto";

/*
| REVIEW ACTIONS (staff). The lifecycle service is the authority: it checks the actor's own Access (ALL scope, never BRANCH, ASSIGNED or OWN; reassignment
| needs report_cards.review_manage listed explicitly, and review itself must be listed explicitly at ALL too: a School Admin's blanket access counts for neither) inside the transaction. These use cases only pass the
| authenticated actor and Access through, and for a reassignment resolve the target's real Access on the server.
*/
interface Dependencies { reportCardsRepository: ReportCardsRepository; reportCardLifecycleService: ReportCardLifecycleService; reportCardRevisionsRepository: ReportCardRevisionsRepository; accessService: AccessService }
type Actor = { userId: string };

export class ClaimReviewUseCase {
	constructor(private readonly d: Dependencies) {}
	execute(cardId: string, access: Access, actor: Actor) { return this.d.reportCardLifecycleService.claim({ cardId, actor, access, now: new Date() }); }
}

export class ApproveReviewUseCase {
	constructor(private readonly d: Dependencies) {}
	execute(cardId: string, access: Access, actor: Actor) { return this.d.reportCardLifecycleService.approve({ cardId, actor, access, now: new Date() }); }
}

/** Send a submitted or under-review revision back for correction. */
export class ReturnReviewUseCase {
	constructor(private readonly d: Dependencies) {}
	execute(cardId: string, dto: ReviewReturnDtoType, access: Access, actor: Actor) {
		return this.d.reportCardLifecycleService.returnForCorrection({ cardId, reason: dto.reason, actor, access, now: new Date(), from: ["submitted", "under_review"] });
	}
}

/** Return an APPROVED revision that is not released (stale approval). The approval is cancelled by an appended action; the correction is revision N+1. A released revision cannot use this. */
export class ReturnApprovedReviewUseCase {
	constructor(private readonly d: Dependencies) {}
	execute(cardId: string, dto: ReviewReturnDtoType, access: Access, actor: Actor) {
		return this.d.reportCardLifecycleService.returnForCorrection({ cardId, reason: dto.reason, actor, access, now: new Date(), from: ["approved"] });
	}
}

export class ReassignReviewUseCase {
	constructor(private readonly d: Dependencies) {}

	async execute(cardId: string, dto: ReassignReviewDtoType, access: Access, actor: Actor) {
		assertMayManageReviews(access, "reassign report card reviews");
		const target = await this.resolveTarget(dto.reviewerUserId);
		return this.d.reportCardLifecycleService.reassign({ cardId, actor, access, target, reason: dto.reason, now: new Date() });
	}

	/** The target is looked up by account in THIS school only and loaded fresh through the same AccessService the session uses. Nothing about their role or scope comes from the request. */
	private async resolveTarget(userId: string): Promise<{ userId: string; access: Access }> {
		const member = await this.d.reportCardRevisionsRepository.staffMembershipOf(userId);
		if (!member) throw reportCardErrors.reviewerIneligible("they are not a staff member of this school");
		if (member.status !== "active") throw reportCardErrors.reviewerIneligible("their account is not active in this school");
		this.d.accessService.invalidate(member.id);
		try {
			return { userId, access: await this.d.accessService.load({ realm: "school", membershipId: member.id, userId }) };
		} catch {
			throw reportCardErrors.reviewerIneligible("their access could not be verified");
		}
	}
}

/*
| PREPARER ACTIONS (staff): submit, correct, recall. After authentication and tenant resolution the order is fixed: 404, then 403, then 409.
|  1. the card must be visible to the actor under their report_cards.view scope (404 otherwise; the route has no permission guard so that a caller without the
|     generate grant learns nothing about cards they cannot see)
|  2. a non-staff account, a caller without report_cards.generate, or a caller who may not work on THAT class (ALL, or its class teacher) is refused: 403
|  3. the lifecycle service decides state, content and, for recall, that the actor is the submitter (409 / 403)
*/
async function assertMayWorkOnCard(d: Dependencies, cardId: string, access: Access, what: string): Promise<void> {
	const card = await d.reportCardsRepository.cards.findFirst({ where: { AND: [{ id: cardId }, cardsViewWhere(access)] }, include: CARD_INCLUDE });
	if (!card) throw reportCardErrors.notFound();
	if (access.persona !== "STAFF" || !access.can("report_cards.generate")) throw reportCardErrors.notAllowed(what);
	if (!mayWorkOnClass(access, card.class?.classTeacherId ?? null)) throw reportCardErrors.notYourClass();
}

/** draft -> submitted. The actor becomes the preparer (submitter) of the revision. */
export class SubmitReviewUseCase {
	constructor(private readonly d: Dependencies) {}
	async execute(cardId: string, access: Access, actor: Actor) {
		await assertMayWorkOnCard(this.d, cardId, access, "submit report cards for review");
		return this.d.reportCardLifecycleService.submit({ cardId, actor, now: new Date() });
	}
}

/** After a return: opens revision n+1 as a draft. Anyone who may work on the class can do it, not only the original submitter. */
export class CorrectReviewUseCase {
	constructor(private readonly d: Dependencies) {}
	async execute(cardId: string, access: Access, actor: Actor) {
		await assertMayWorkOnCard(this.d, cardId, access, "correct report cards");
		return this.d.reportCardLifecycleService.correct({ cardId, actor, now: new Date() });
	}
}

/** submitted -> draft, only by the account that submitted it and only while nobody has claimed it (the service checks both). */
export class RecallReviewUseCase {
	constructor(private readonly d: Dependencies) {}
	async execute(cardId: string, access: Access, actor: Actor) {
		await assertMayWorkOnCard(this.d, cardId, access, "take back a submitted report card");
		return this.d.reportCardLifecycleService.recall({ cardId, actor, now: new Date() });
	}
}

/** A message on the review record: an ALL-scope reviewer, or the submitter of the open revision (the service decides which). Staff only. */
export class ClarifyReviewUseCase {
	constructor(private readonly d: Dependencies) {}
	async execute(cardId: string, dto: ClarifyReviewDtoType, access: Access, actor: Actor) {
		if (access.persona !== "STAFF") throw reportCardErrors.notAllowed("write on this review");
		return this.d.reportCardLifecycleService.clarify({ cardId, message: dto.message, actor, access, now: new Date() });
	}
}

/** The messages on a card's review record. Staff only: an ALL-scope reviewer, or an account that submitted a revision of this card. Nobody else learns whether the card exists. */
export class ListClarificationsUseCase {
	constructor(private readonly d: Dependencies) {}
	async execute(cardId: string, access: Access, actor: Actor) {
		if (access.persona !== "STAFF") throw reportCardErrors.notAllowed("read this review");
		const revs = this.d.reportCardRevisionsRepository;
		if (mayReview(access)) {
			if (!(await this.d.reportCardsRepository.cards.findFirst({ where: { id: cardId }, select: { id: true } }))) throw reportCardErrors.notFound();
		} else if (!(await revs.hasSubmitted(cardId, actor.userId))) {
			throw reportCardErrors.notAllowed("read this review");
		}
		return { cardId, clarifications: await revs.clarificationsOf(cardId) };
	}
}
