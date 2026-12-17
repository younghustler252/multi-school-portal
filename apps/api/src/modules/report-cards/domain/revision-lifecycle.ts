import { reportCardErrors } from "./report-cards.errors";

/*
|--------------------------------------------------------------------------
| REPORT CARD REVISION LIFECYCLE (pure: no database, no clock). The ONE place that says which status may follow which.
| The database guard (report_card_revision_guard) enforces the same table, so a bug here cannot write an illegal move.
|
|   draft ----------> submitted ---> under_review ---> approved ---> released ---> superseded   (a newer revision was released)
|     |  ^                 |              |                |             \--------> withdrawn   (taken back, with a reason)
|     |  |  (recall)       v              v                \-> replaced
|     |  \-----------+--- returned <--- approved too (stale return, N+1 correction; frozen history: the correction is a NEW revision, origin 'correction')
|     \--> released   TEMPORARY direct release by an authorised publisher (no submit/review/approve is recorded), removed in R2.3 piece 4
|     \--> discarded
|
| Open revisions (at most one per card, named by ReportCard.openRevisionId): draft, submitted, under_review, approved.
| A returned revision is history: it keeps its status for ever and leaves the open set, so the correction can be opened beside it.
| Released (at most one per card, named by ReportCard.releasedRevisionId): released.
|--------------------------------------------------------------------------
*/
export const REVISION_STATUSES = ["draft", "submitted", "under_review", "returned", "approved", "released", "superseded", "withdrawn", "replaced", "discarded"] as const;
export type RevisionStatus = typeof REVISION_STATUSES[number];

export const OPEN_STATUSES: readonly RevisionStatus[] = ["draft", "submitted", "under_review", "approved"];
export const isOpenStatus = (s: string): boolean => (OPEN_STATUSES as readonly string[]).includes(s);

export const TRANSITIONS: Readonly<Record<RevisionStatus, readonly RevisionStatus[]>> = {
	draft: ["submitted", "released", "discarded"],
	submitted: ["under_review", "returned", "draft"],
	under_review: ["returned", "approved"],
	returned: [],
	approved: ["released", "replaced", "returned"],
	released: ["superseded", "withdrawn"],
	superseded: [], withdrawn: [], replaced: [], discarded: [],
};

export const canMove = (from: string, to: string): boolean => ((TRANSITIONS as Record<string, readonly string[]>)[from] ?? []).includes(to);
export function assertMove(from: string, to: string): void {
	if (!canMove(from, to)) throw reportCardErrors.illegalTransition(from, to);
}

/** Only a draft may have its content changed. */
export const isEditableRevision = (s: string): boolean => s === "draft";

export const REVISION_ORIGINS = ["generated", "correction", "amendment", "backfill"] as const;
/** Family-facing: a released revision of these origins is an amended (re-issued) report. */
export const isAmendedOrigin = (origin: string): boolean => origin === "amendment" || origin === "correction";

export const REOPEN_POLICIES = ["flag_outdated", "withdraw"] as const;
export type ReopenPolicy = typeof REOPEN_POLICIES[number];
export const DEFAULT_REOPEN_POLICY: ReopenPolicy = "flag_outdated";

export const requireReason = (reason: string | null | undefined, what: string): string => {
	const r = (reason ?? "").trim();
	if (!r) throw reportCardErrors.reasonRequired(what);
	return r;
};
