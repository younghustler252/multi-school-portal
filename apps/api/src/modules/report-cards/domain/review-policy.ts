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
export const REVIEW_MANAGE_PERMISSION = "report_cards.review_manage";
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

/** The claim that is in force: the claim action that no reassign action refers to. The original claim is never rewritten; a reassignment adds a reassign action and a paired claim. */
export function effectiveClaim(actions: readonly ReviewActionRow[]): ReviewActionRow | null {
	const replaced = new Set(actions.filter(a => a.action === "reassign" && a.refersToActionId).map(a => a.refersToActionId as string));
	const live = actions.filter(a => a.action === "claim" && !replaced.has(a.id));
	return live.length ? live[live.length - 1] : null;
}

/** Who may approve or return an under_review revision: the actor of the claim in force (the effective assignee). */
export function claimerOf(actions: readonly ReviewActionRow[]): string | null {
	return effectiveClaim(actions)?.actorId ?? null;
}

/** The claim history of a revision, oldest first, as "who held it and how they got it". */
export function assignmentHistory(actions: readonly ReviewActionRow[]): Array<{ actionId: string; reviewerId: string | null; via: "claim" | "reassign" }> {
	return actions.filter(a => a.action === "claim").map(a => ({ actionId: a.id, reviewerId: a.actorId, via: a.refersToActionId ? "reassign" as const : "claim" as const }));
}

/** Review and review management are staff-only, school-wide (PD-12) and EXPLICIT (PD-1): a role must list the key itself at ALL scope (the Principal template does, custom roles can be granted it). BRANCH, ASSIGNED and OWN grants never count, and neither does the blanket access of a "holds everything" role such as School Admin. */
const holdsExplicitAll = (access: Access, key: string): boolean => access.persona === "STAFF" && access.explicitScopeOf(key) === "ALL";

export const mayReview = (access: Access): boolean => holdsExplicitAll(access, REVIEW_PERMISSION);

/** Same rule for reassignment, on `report_cards.review_manage`. */
export const mayManageReviews = (access: Access): boolean => holdsExplicitAll(access, REVIEW_MANAGE_PERMISSION);

/** Why a person cannot be given a review, or null when they can. Staff only; needs the review permission at ALL scope; not the submitter under strict separation. */
export function reviewerIneligibleReason(target: { userId: string; access: Access }, strict: boolean, submitterId: string | null): string | null {
	if (target.access.userId !== target.userId) return "their account could not be verified";
	if (target.access.persona !== "STAFF") return "only staff can review report cards";
	if (!target.access.explicitScopeOf(REVIEW_PERMISSION)) return "they do not have the review permission (it must be listed on one of their roles)";
	if (!mayReview(target.access)) return "their review permission is not school-wide (it must be ALL scope)";
	if (strict && isSelfReview(submitterId, target.userId)) return "your school requires a different person from the one who submitted it";
	return null;
}

/** Approvals that still count: an approve action that no invalidate action refers to. */
export function effectiveApprovals(actions: readonly ReviewActionRow[]): ReviewActionRow[] {
	const cancelled = new Set(actions.filter(a => a.action === "invalidate" && a.refersToActionId).map(a => a.refersToActionId as string));
	return actions.filter(a => a.action === "approve" && !cancelled.has(a.id));
}

export const isSelfReview = (submitterId: string | null, actorId: string): boolean => !!submitterId && submitterId === actorId;

export function assertMayManageReviews(access: Access, what: string): void {
	if (!mayManageReviews(access)) throw reportCardErrors.notAllowed(what);
}

export function assertMayReview(access: Access, what: string): void {
	if (!mayReview(access)) throw reportCardErrors.notAllowed(what);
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
