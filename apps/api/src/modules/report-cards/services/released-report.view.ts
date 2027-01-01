import type { CardWithRefs } from "../repositories/card-table";
import { snapshotOf } from "../repositories/card-table";
import type { RevisionRow } from "../repositories/report-card-revisions.repository";
import type { CardSnapshot } from "../domain/report-card.policy";
import { isAmendedOrigin } from "../domain/revision-lifecycle";

/*
| THE CANONICAL VIEW OF A RELEASED REVISION. Web pages, staff reads, previews and PDFs all take their content from here, so they cannot disagree.
| Only the revision is read: never the mutable mirror columns of the card, so an open amendment cannot leak into any of them.
| Every field is listed by hand (nothing is spread from a row or a revision).
*/
export interface ReleasedContent {
	snapshot: CardSnapshot | null;
	teacherRemark: string | null; principalRemark: string | null;
	totalScore: number | null; averageScore: number | null; position: number | null; outOf: number | null;
}

export const releasedContent = (rev: RevisionRow): ReleasedContent => ({
	snapshot: snapshotOf(rev), teacherRemark: rev.teacherRemark, principalRemark: rev.principalRemark,
	totalScore: rev.totalScore, averageScore: rev.averageScore, position: rev.position, outOf: rev.totalStudents,
});

export type RevisionState = "current" | "superseded";

export const revisionState = (rev: Pick<RevisionRow, "id">, current: Pick<RevisionRow, "id">): RevisionState => (rev.id === current.id ? "current" : "superseded");

/** Which revision is being shown, and which one is current. A superseded revision is labelled, never hidden. */
export const releaseBlock = (rev: RevisionRow, current: RevisionRow) => ({
	number: rev.revisionNumber, state: revisionState(rev, current), releasedAt: rev.releasedAt,
	supersededAt: rev.id === current.id ? null : (rev.supersededAt ?? null), currentNumber: current.revisionNumber,
});

export const amendmentOf = (rev: Pick<RevisionRow, "origin" | "releasedAt">) => (isAmendedOrigin(rev.origin) ? { amended: true, amendedAt: rev.releasedAt } : { amended: false, amendedAt: null });

const nameOf = (s: { firstName: string; lastName: string }) => `${s.firstName} ${s.lastName}`.trim();

/** The part every caller of a released card gets, family or staff. */
export function releasedCardView(r: CardWithRefs, rev: RevisionRow, current: RevisionRow, delivery: string) {
	const c = releasedContent(rev);
	return {
		id: r.id, status: delivery, student: { id: r.student.id, name: nameOf(r.student), admissionNumber: r.student.admissionNumber },
		class: r.class ? { id: r.class.id, name: r.class.name } : null, term: { id: r.term.id, name: r.term.name, session: r.term.session.name },
		teacherRemark: c.teacherRemark, principalRemark: c.principalRemark,
		totalScore: c.totalScore, averageScore: c.averageScore, position: c.position, outOf: c.outOf,
		publishedAt: rev.releasedAt, generatedAt: c.snapshot?.generatedAt ? new Date(c.snapshot.generatedAt) : null, snapshot: c.snapshot,
		...amendmentOf(rev), revision: releaseBlock(rev, current),
	};
}

/*
| The seam for R2.4 W2 (frozen branding and template snapshots). In W1 the school's branding and template are still read live when a page is
| rendered, so this answers "nothing frozen". W2 reads rev.brandingSnapshotId / rev.templateVersionId here and nowhere else.
*/
export const frozenBrandingFor = (_rev: RevisionRow): null => null;
