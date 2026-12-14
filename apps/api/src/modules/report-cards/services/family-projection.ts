import type { CardWithRefs } from "../repositories/card-table";
import { snapshotOf } from "../repositories/card-table";
import type { RevisionRow } from "../repositories/report-card-revisions.repository";
import { isAmendedOrigin } from "../domain/revision-lifecycle";

/*
| WHAT A FAMILY MAY SEE. Every field is listed by hand: nothing is spread from a Prisma row or a revision, so a column added to those
| tables later cannot reach a family response. Content comes from the released revision only. The reasons for an amendment or a
| withdrawal, who prepared or released it, actions, hashes and the open revision never appear.
*/
const nameOf = (s: { firstName: string; lastName: string }) => `${s.firstName} ${s.lastName}`.trim();
const amendment = (rev: Pick<RevisionRow, "origin" | "releasedAt">) => isAmendedOrigin(rev.origin) ? { amended: true, amendedAt: rev.releasedAt } : { amended: false, amendedAt: null };
const deliveryStatus = (legacy: string) => legacy === "sent" ? "sent" : "published";

export const familyListRow = (r: CardWithRefs, rev: RevisionRow) => {
	const snap = snapshotOf(rev);
	return {
		id: r.id, status: deliveryStatus(r.status), student: { id: r.student.id, name: nameOf(r.student), admissionNumber: r.student.admissionNumber },
		class: r.class ? { id: r.class.id, name: r.class.name } : null, term: { id: r.term.id, name: r.term.name, session: r.term.session.name },
		totalScore: rev.totalScore, averageScore: rev.averageScore, position: rev.position, outOf: rev.totalStudents,
		subjects: snap?.result.subjectsCounted ?? 0, missingSubjects: snap?.result.missing.length ?? 0, publishedAt: rev.releasedAt,
		...amendment(rev),
	};
};

export const familyCard = (r: CardWithRefs, rev: RevisionRow) => {
	const snap = snapshotOf(rev);
	return {
		id: r.id, status: deliveryStatus(r.status), student: { id: r.student.id, name: nameOf(r.student), admissionNumber: r.student.admissionNumber },
		class: r.class ? { id: r.class.id, name: r.class.name } : null, term: { id: r.term.id, name: r.term.name, session: r.term.session.name },
		teacherRemark: rev.teacherRemark, principalRemark: rev.principalRemark,
		totalScore: rev.totalScore, averageScore: rev.averageScore, position: rev.position, outOf: rev.totalStudents,
		publishedAt: rev.releasedAt, generatedAt: snap?.generatedAt ? new Date(snap.generatedAt) : null, snapshot: snap,
		...amendment(rev), can: { download: true },
	};
};

export const familyHistory = (r: CardWithRefs, revisions: RevisionRow[], currentId: string | null) => ({
	id: r.id, student: { id: r.student.id, name: nameOf(r.student) }, term: { id: r.term.id, name: r.term.name, session: r.term.session.name },
	current: revisions.find(v => v.id === currentId)?.revisionNumber ?? null,
	versions: revisions.map(v => ({
		revision: v.revisionNumber, current: v.id === currentId, releasedAt: v.releasedAt,
		totalScore: v.totalScore, averageScore: v.averageScore, position: v.position, outOf: v.totalStudents, ...amendment(v),
	})),
});
