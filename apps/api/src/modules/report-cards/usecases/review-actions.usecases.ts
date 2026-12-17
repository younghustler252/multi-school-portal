import type { Access, AccessService } from "../../../foundation/access.service";
import type { ReportCardLifecycleService } from "../services/report-card-lifecycle.service";
import type { ReportCardRevisionsRepository } from "../repositories/report-card-revisions.repository";
import { assertMayManageReviews } from "../domain/review-policy";
import { reportCardErrors } from "../domain/report-cards.errors";
import type { ReassignReviewDtoType, ReviewReturnDtoType } from "../dtos/report-card.dto";

/*
| REVIEW ACTIONS (staff). The lifecycle service is the authority: it checks the actor's own Access (ALL scope, never BRANCH, ASSIGNED or OWN; reassignment
| needs report_cards.review_manage listed explicitly, a School Admin's blanket access does not count) inside the transaction. These use cases only pass the
| authenticated actor and Access through, and for a reassignment resolve the target's real Access on the server.
*/
interface Dependencies { reportCardLifecycleService: ReportCardLifecycleService; reportCardRevisionsRepository: ReportCardRevisionsRepository; accessService: AccessService }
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
