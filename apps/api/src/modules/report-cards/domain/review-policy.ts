import type { Access } from "../../../foundation/access.service";
import type { SettingDef } from "../../../foundation/settings.engine";
import { reportCardErrors } from "./report-cards.errors";

/*
|--------------------------------------------------------------------------
| REPORT-LEVEL REVIEW POLICY (pure: no database, no clock). Decisions PD-1, PD-4, G2, G3 of REPORT_CARDS_R2_3_DECISIONS.md.
|
|   ONE review stage between submission and release (PD-1). Claim, approve and return are actions inside it, recorded with step "review".
|   Only a holder of report_cards.review may claim, approve or return. The reviewer who claimed a revision is the only one who may
|   approve it or return it from under_review; any reviewer may return a revision nobody has claimed yet.
|   The submitter may recall it only while it is unclaimed (status submitted).
|   Separation of duties (PD-4): allowed by default and flagged; with the school setting report_cards.strict_separation on, the
|   submitter cannot claim or approve (and, from piece 4 on, release) their own submission.
|--------------------------------------------------------------------------
*/
export const REVIEW_STEP = "review";
export const REVIEW_PERMISSION = "report_cards.review";
export const STRICT_SEPARATION_SETTING = "report_cards.strict_separation";
export const CLARIFICATION_MAX_LENGTH = 2000;

export const REPORT_CARD_SETTING_DEFS: readonly SettingDef[] = [
	{
		key: STRICT_SEPARATION_SETTING, kind: "boolean", group: "Report cards", default: false,
		label: "Require a different person to review report cards",
		description: "Off (default): the person who submitted a report card may also review and approve it; when they do, the approval is flagged in the audit trail. On: the person who submitted a report card can no longer claim, approve or release it; someone else must.",
	},
];

export interface ReviewActionRow { id: string; action: string; actorId: string | null; refersToActionId: string | null; createdAt: Date }

/** Who holds the review of an under_review revision: the actor of its latest claim. */
export function claimerOf(actions: readonly ReviewActionRow[]): string | null {
	const claims = actions.filter(a => a.action === "claim");
	return claims.length ? claims[claims.length - 1].actorId : null;
}

/** Approvals that still count: an approve action that no invalidate action refers to. */
export function effectiveApprovals(actions: readonly ReviewActionRow[]): ReviewActionRow[] {
	const cancelled = new Set(actions.filter(a => a.action === "invalidate" && a.refersToActionId).map(a => a.refersToActionId as string));
	return actions.filter(a => a.action === "approve" && !cancelled.has(a.id));
}

export const isSelfReview = (submitterId: string | null, actorId: string): boolean => !!submitterId && submitterId === actorId;

export function assertMayReview(access: Access, what: string): void {
	if (!access.can(REVIEW_PERMISSION)) throw reportCardErrors.notAllowed(what);
}

export function assertSeparation(strict: boolean, submitterId: string | null, actorId: string, what: string): void {
	if (strict && isSelfReview(submitterId, actorId)) throw reportCardErrors.separationOfDuties(what);
}

export function cleanClarification(text: string | null | undefined): string {
	const t = (text ?? "").trim();
	if (!t) throw reportCardErrors.reasonRequired("send this message");
	if (t.length > CLARIFICATION_MAX_LENGTH) throw reportCardErrors.clarificationTooLong(CLARIFICATION_MAX_LENGTH);
	return t;
}
