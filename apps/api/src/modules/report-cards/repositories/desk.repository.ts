import { getTenantClient } from "../../../infrastructure/database/prisma/prisma.client";
import { ENROLMENT_STATUSES } from "../../grades/repositories/enrolment-statuses";

/*
| REPORT CARDS DESK: read-only data access (R2.3 piece 5). No method here writes anything.
| ONE statement (a CTE) derives the report-level stage of every card of a term for the classes the caller may see, plus the students who are
| expected to have a card and have none. Counts and queue rows are two outer SELECTs over the same CTE with the same parameters, so they cannot disagree.
*/
export const DESK_STAGES = ["expected", "draft", "submitted", "under_review", "returned", "approved", "published"] as const;
export type DeskStage = typeof DESK_STAGES[number];

/** Attention indicator -> the CTE column that holds it. Only these names ever reach the SQL text. */
export const ATTENTION_COLUMNS = {
	returned_awaiting_correction: "a_returned",
	submitted_awaiting_claim: "a_submitted",
	under_review: "a_review",
	stale_source: "a_stale",
	incomplete_required_content: "a_incomplete",
	approved_awaiting_release: "a_approved",
} as const;
export type Attention = keyof typeof ATTENTION_COLUMNS;

export interface DeskCtx { termId: string; classIds: string[] | null; staleCardIds: string[]; reviewerId: string | null }
export interface DeskCounts {
	byStage: Record<DeskStage, number>; total: number; readyForPublication: number; attention: Record<Attention, number>;
}
export interface DeskRowRecord {
	cardId: string | null; studentId: string; studentFirst: string; studentLast: string; admissionNumber: string | null;
	classId: string | null; className: string | null; branchId: string | null;
	stage: DeskStage; hasReleased: boolean; revisionId: string | null; revisionNumber: number | null; submittedAt: Date | null; missingCount: number;
	stale: boolean; incomplete: boolean; effectiveApproval: boolean; reviewerId: string | null; ready: boolean; attention: Attention[];
}
export interface ScopeClass { id: string; name: string; branchId: string | null; classTeacherId: string | null }

const CTE = `
WITH cards AS (
	SELECT rc."id" AS card_id, rc."studentId" AS student_id, rc."classId" AS class_id, rc."openRevisionId" AS open_id, rc."releasedRevisionId" AS released_id
	FROM "ReportCard" rc
	WHERE rc."termId" = $1 AND ($2::text[] IS NULL OR rc."classId" = ANY($2::text[]))
), latest AS (
	SELECT DISTINCT ON (r."reportCardId") r."reportCardId" AS card_id, r."status" AS status
	FROM "ReportCardRevision" r WHERE r."reportCardId" IN (SELECT card_id FROM cards)
	ORDER BY r."reportCardId", r."revisionNumber" DESC
), claim AS (
	SELECT DISTINCT ON (a."revisionId") a."revisionId" AS revision_id, a."actorId" AS reviewer_id
	FROM "ReportCardAction" a
	WHERE a."action" = 'claim' AND a."revisionId" IN (SELECT open_id FROM cards WHERE open_id IS NOT NULL)
		AND NOT EXISTS (SELECT 1 FROM "ReportCardAction" x WHERE x."action" = 'reassign' AND x."refersToActionId" = a."id")
	ORDER BY a."revisionId", a."createdAt" DESC, a."id" DESC
), approved AS (
	SELECT DISTINCT a."revisionId" AS revision_id FROM "ReportCardAction" a
	WHERE a."action" = 'approve' AND a."revisionId" IN (SELECT open_id FROM cards WHERE open_id IS NOT NULL)
		AND NOT EXISTS (SELECT 1 FROM "ReportCardAction" i WHERE i."action" = 'invalidate' AND i."refersToActionId" = a."id")
), have AS (
	SELECT c.card_id, c.student_id, c.class_id, (c.released_id IS NOT NULL) AS has_released,
		o."id" AS revision_id, o."revisionNumber" AS revision_number, o."submittedAt" AS submitted_at,
		CASE WHEN o."id" IS NOT NULL AND jsonb_typeof(o."missingSubjects") = 'array' THEN jsonb_array_length(o."missingSubjects") ELSE 0 END AS missing_count,
		(o."id" IS NOT NULL AND c.card_id = ANY($3::text[])) AS stale,
		CASE WHEN o."id" IS NOT NULL THEN o."status" WHEN l.status = 'returned' THEN 'returned' WHEN c.released_id IS NOT NULL THEN 'published' ELSE 'expected' END AS stage,
		cl.reviewer_id AS reviewer_id, (ap.revision_id IS NOT NULL) AS effective_approval
	FROM cards c
	LEFT JOIN "ReportCardRevision" o ON o."id" = c.open_id
	LEFT JOIN latest l ON l.card_id = c.card_id
	LEFT JOIN claim cl ON cl.revision_id = c.open_id
	LEFT JOIN approved ap ON ap.revision_id = c.open_id
), expecting AS (
	SELECT NULL::text AS card_id, e."studentId" AS student_id, e."classId" AS class_id, false AS has_released,
		NULL::text AS revision_id, NULL::int AS revision_number, NULL::timestamp AS submitted_at, 0 AS missing_count, false AS stale,
		'expected'::text AS stage, NULL::text AS reviewer_id, false AS effective_approval
	FROM "Enrolment" e
	WHERE e."termId" = $1 AND e."status"::text = ANY($4::text[]) AND ($2::text[] IS NULL OR e."classId" = ANY($2::text[]))
		AND NOT EXISTS (SELECT 1 FROM "ReportCard" rc WHERE rc."studentId" = e."studentId" AND rc."termId" = e."termId")
), unioned AS (
	SELECT * FROM have UNION ALL SELECT * FROM expecting
), desk AS (
	SELECT u.*, (u.missing_count > 0) AS incomplete,
		(u.stage = 'returned') AS a_returned, (u.stage = 'submitted') AS a_submitted, (u.stage = 'under_review') AS a_review,
		(u.stale) AS a_stale, (u.missing_count > 0) AS a_incomplete, (u.stage = 'approved' AND u.effective_approval) AS a_approved,
		(u.stage = 'approved' AND u.effective_approval AND NOT u.stale AND u.missing_count = 0) AS ready
	FROM unioned u WHERE ($5::text IS NULL OR u.reviewer_id = $5::text)
)`;

export class DeskRepository {
	private get db() { return getTenantClient(); }
	private args(c: DeskCtx): unknown[] { return [c.termId, c.classIds, c.staleCardIds, [...ENROLMENT_STATUSES], c.reviewerId]; }

	/** The classes the caller's view scope reaches (the scope itself is built by the caller from report_cards.view). */
	classesWhere(where: Record<string, unknown>): Promise<ScopeClass[]> {
		return this.db.class.findMany({ where: where as never, select: { id: true, name: true, branchId: true, classTeacherId: true }, orderBy: [{ name: "asc" }, { id: "asc" }] }) as Promise<ScopeClass[]>;
	}
	term(id: string) { return this.db.term.findUnique({ where: { id }, select: { id: true, name: true, session: { select: { name: true } } } }); }
	currentTermId() { return this.db.term.findFirst({ where: { isCurrent: true }, select: { id: true } }).then(t => t?.id ?? null); }
	async branchNames(ids: string[]): Promise<Map<string, string>> {
		if (!ids.length) return new Map();
		return new Map((await this.db.branch.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })).map(b => [b.id, b.name]));
	}
	async staffNames(ids: string[]): Promise<Map<string, string>> {
		if (!ids.length) return new Map();
		return new Map((await this.db.staff.findMany({ where: { id: { in: ids } }, select: { id: true, firstName: true, lastName: true } })).map(s => [s.id, `${s.firstName} ${s.lastName}`.trim()]));
	}
	/** Display names of accounts (staff memberships) by user id. Accounts without a staff membership have no name here. */
	async userNames(userIds: string[]): Promise<Map<string, string>> {
		const ids = [...new Set(userIds.filter(Boolean))];
		if (!ids.length) return new Map();
		const members = await this.db.membership.findMany({ where: { userId: { in: ids }, persona: "STAFF" }, select: { userId: true, personaEntityId: true } });
		const staff = await this.staffNames([...new Set(members.map(m => m.personaEntityId).filter((x): x is string => !!x))]);
		return new Map(members.filter(m => m.personaEntityId && staff.has(m.personaEntityId)).map(m => [m.userId, staff.get(m.personaEntityId!)!]));
	}
	async isStaffUser(userId: string): Promise<boolean> {
		return (await this.db.membership.count({ where: { userId, persona: "STAFF" } })) > 0;
	}

	/** Open revisions of the term with a recorded source fingerprint: the only rows whose staleness has to be computed in code (the comparison is not expressible in SQL). */
	async openFingerprints(termId: string, classIds: string[] | null): Promise<Array<{ cardId: string; classId: string; fingerprint: string[] }>> {
		const rows = await this.db.reportCard.findMany({
			where: { termId, openRevisionId: { not: null }, classId: classIds ? { in: classIds } : { not: null } },
			select: { id: true, classId: true, openRevision: { select: { sourceFingerprint: true } } },
		});
		return rows.filter(r => r.classId && r.openRevision && r.openRevision.sourceFingerprint.length > 0).map(r => ({ cardId: r.id, classId: r.classId!, fingerprint: r.openRevision!.sourceFingerprint }));
	}

	async counts(c: DeskCtx): Promise<DeskCounts> {
		const rows = await this.db.$queryRawUnsafe<Array<Record<string, unknown>>>(`${CTE}
			SELECT stage, count(*)::int AS n, count(*) FILTER (WHERE ready)::int AS ready,
				count(*) FILTER (WHERE a_returned)::int AS a_returned, count(*) FILTER (WHERE a_submitted)::int AS a_submitted, count(*) FILTER (WHERE a_review)::int AS a_review,
				count(*) FILTER (WHERE a_stale)::int AS a_stale, count(*) FILTER (WHERE a_incomplete)::int AS a_incomplete, count(*) FILTER (WHERE a_approved)::int AS a_approved
			FROM desk GROUP BY stage`, ...this.args(c));
		const out: DeskCounts = {
			byStage: Object.fromEntries(DESK_STAGES.map(s => [s, 0])) as Record<DeskStage, number>, total: 0, readyForPublication: 0,
			attention: Object.fromEntries(Object.keys(ATTENTION_COLUMNS).map(k => [k, 0])) as Record<Attention, number>,
		};
		for (const r of rows) {
			const stage = r.stage as DeskStage; if (!(stage in out.byStage)) continue;
			out.byStage[stage] = Number(r.n); out.total += Number(r.n); out.readyForPublication += Number(r.ready);
			for (const [k, col] of Object.entries(ATTENTION_COLUMNS)) out.attention[k as Attention] += Number(r[col]);
		}
		return out;
	}

	/** The effective reviewers currently holding a revision in scope, with how many each holds (the options of the reviewer filter). */
	async reviewers(c: DeskCtx): Promise<Array<{ userId: string; count: number }>> {
		const rows = await this.db.$queryRawUnsafe<Array<{ reviewer_id: string; n: number }>>(`${CTE}
			SELECT reviewer_id, count(*)::int AS n FROM desk WHERE reviewer_id IS NOT NULL GROUP BY reviewer_id ORDER BY reviewer_id`, ...this.args({ ...c, reviewerId: null }));
		return rows.map(r => ({ userId: r.reviewer_id, count: Number(r.n) }));
	}

	async rows(c: DeskCtx, f: { stage: DeskStage | null; ready: boolean; attention: Attention | null; page: number; limit: number }): Promise<{ total: number; rows: DeskRowRecord[] }> {
		const attentionSql = f.attention ? `AND d.${ATTENTION_COLUMNS[f.attention]}` : "";
		const raw = await this.db.$queryRawUnsafe<Array<Record<string, any>>>(`${CTE}
			, filtered AS (
				SELECT d.*, s."firstName" AS student_first, s."lastName" AS student_last, s."admissionNumber" AS admission_number,
					k."name" AS class_name, k."branchId" AS branch_id
				FROM desk d JOIN "Student" s ON s."id" = d.student_id LEFT JOIN "Class" k ON k."id" = d.class_id
				WHERE ($6::text IS NULL OR d.stage = $6::text) AND ($7::boolean IS NOT TRUE OR d.ready) ${attentionSql}
			), total AS (SELECT count(*)::int AS n FROM filtered), page AS (
				SELECT * FROM filtered
				ORDER BY class_name ASC NULLS LAST, student_last ASC, student_first ASC, COALESCE(card_id, student_id) ASC
				LIMIT $8 OFFSET $9
			)
			SELECT total.n AS total, p.* FROM total LEFT JOIN page p ON true
			ORDER BY p.class_name ASC NULLS LAST, p.student_last ASC, p.student_first ASC, COALESCE(p.card_id, p.student_id) ASC`, ...this.args(c), f.stage, f.ready, f.limit, (f.page - 1) * f.limit);
		const total = raw.length ? Number(raw[0].total) : 0;
		const pageRows = raw.filter(r => r.student_id);
		const rows = pageRows.map<DeskRowRecord>(r => {
			const attention: Attention[] = [];
			if (r.a_returned) attention.push("returned_awaiting_correction");
			if (r.a_submitted) attention.push("submitted_awaiting_claim");
			if (r.a_review) attention.push("under_review");
			if (r.stale) attention.push("stale_source");
			if (r.incomplete) attention.push("incomplete_required_content");
			if (r.a_approved) attention.push("approved_awaiting_release");
			return {
				cardId: r.card_id, studentId: r.student_id, studentFirst: r.student_first, studentLast: r.student_last, admissionNumber: r.admission_number,
				classId: r.class_id, className: r.class_name, branchId: r.branch_id, stage: r.stage, hasReleased: !!r.has_released,
				revisionId: r.revision_id, revisionNumber: r.revision_number === null ? null : Number(r.revision_number), submittedAt: r.submitted_at, missingCount: Number(r.missing_count),
				stale: !!r.stale, incomplete: !!r.incomplete, effectiveApproval: !!r.effective_approval, reviewerId: r.reviewer_id, ready: !!r.ready, attention,
			};
		});
		return { total, rows };
	}

	/** Everything the review workspace reads about one card, in four bounded statements. */
	async revisionsOf(cardId: string) { return this.db.reportCardRevision.findMany({ where: { reportCardId: cardId }, orderBy: { revisionNumber: "asc" } }); }
	async actionsOfCard(cardId: string) {
		return this.db.reportCardAction.findMany({
			where: { reportCardId: cardId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }],
			select: { id: true, revisionId: true, action: true, step: true, actorId: true, reason: true, fromStatus: true, toStatus: true, refersToActionId: true, createdAt: true },
		});
	}
}
