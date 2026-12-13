/*
| R2.2 piece 2: backfill of ReportCardRevision rows from the legacy ReportCard columns, for ONE tenant schema at a time.
| The caller points the connection at the tenant schema (search_path). Nothing here loops over schools.
|  - inventory(): read-only classification of every card (B1 released, B2 draft, B3 no snapshot, B4 previously unpublished, invalid)
|  - backfill():  idempotent, one transaction per term; inserts revision 1 and fills a pointer only while that pointer is NULL
|  - reconcile(): read-only consistency checks to run after the backfill and before the application switch
| Nothing is invented: no submit/approve/release action, no ReportRelease, no contentHash, no template or branding link.
| A released revision carries releasedAt/releasedById only when the card has publishedAt/publishedById.
*/
export const BACKFILL_ORIGIN = "backfill";

export interface SqlClient {
	query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<{ rows: T[]; rowCount: number | null }>;
}
export interface SqlRunner extends SqlClient {
	transaction<T>(work: (tx: SqlClient) => Promise<T>): Promise<T>;
}

export const clientRunner = (client: SqlClient): SqlRunner => ({
	query: (text, params) => client.query(text, params),
	async transaction(work) {
		await client.query("BEGIN");
		try {
			const out = await work(client);
			await client.query("COMMIT");
			return out;
		} catch (error) {
			await client.query("ROLLBACK").catch(() => undefined);
			throw error;
		}
	},
});

const VALID_SNAPSHOT = `coalesce(jsonb_typeof(c."snapshot") = 'object' AND jsonb_typeof(c."snapshot"->'fingerprint') = 'array' AND jsonb_typeof(c."snapshot"->'result') = 'object', false)`;
const EMPTY_SNAPSHOT = `(c."snapshot" IS NULL OR jsonb_typeof(c."snapshot") = 'null')`;
const NO_REVISION = `NOT EXISTS (SELECT 1 FROM "ReportCardRevision" r WHERE r."reportCardId" = c."id")`;
const IS_RELEASED_STATUS = `c."status"::text IN ('published', 'sent')`;

export type BackfillClass = "B1" | "B2" | "B3" | "B4" | "invalid" | "migrated";

const CLASS_SQL = `CASE
	WHEN NOT ${NO_REVISION} THEN 'migrated'
	WHEN c."unpublishReason" IS NOT NULL THEN 'B4'
	WHEN ${EMPTY_SNAPSHOT} THEN 'B3'
	WHEN NOT ${VALID_SNAPSHOT} THEN 'invalid'
	WHEN ${IS_RELEASED_STATUS} THEN 'B1'
	ELSE 'B2' END`;

export type UnclassifiedReason = "snapshot_invalid" | "published_without_snapshot" | "b4_snapshot_missing" | "b4_snapshot_invalid";
export interface UnclassifiedCard { cardId: string; termId: string; status: string; reason: UnclassifiedReason }

export interface Inventory {
	totalCards: number;
	alreadyHaveRevisions: number;
	B1: number; B2: number; B3: number; B4: number; invalid: number;
	b3Draft: number;
	b4Backfillable: number;
	b4Unusable: number;
	termsToBackfill: number;
	maxCardsPerTerm: number;
	snapshotBytes: number;
	anomalies: {
		releasedWithoutPublishedAt: number;
		releasedWithoutPublishedById: number;
		publishedWithUnpublishReason: number;
		draftWithPublicationStamps: number;
		b3PublishedOrSent: number;
	};
	legacyColumns: { pdfUrl: number; emailSentAt: number; smsSentAt: number };
	unclassified: UnclassifiedCard[];
	unclassifiedTotal: number;
}

const UNCLASSIFIED_SAMPLE = 200;

export async function inventory(db: SqlClient): Promise<Inventory> {
	const { rows: [t] } = await db.query<Record<string, string | null>>(`
		SELECT count(*) AS total,
			count(*) FILTER (WHERE ${CLASS_SQL} = 'migrated') AS migrated,
			count(*) FILTER (WHERE ${CLASS_SQL} = 'B1') AS b1,
			count(*) FILTER (WHERE ${CLASS_SQL} = 'B2') AS b2,
			count(*) FILTER (WHERE ${CLASS_SQL} = 'B3') AS b3,
			count(*) FILTER (WHERE ${CLASS_SQL} = 'B4') AS b4,
			count(*) FILTER (WHERE ${CLASS_SQL} = 'invalid') AS invalid,
			coalesce(sum(pg_column_size(c."snapshot")) FILTER (WHERE ${NO_REVISION}), 0) AS bytes,
			count(*) FILTER (WHERE ${CLASS_SQL} = 'B1' AND c."publishedAt" IS NULL) AS no_published_at,
			count(*) FILTER (WHERE ${CLASS_SQL} = 'B1' AND c."publishedById" IS NULL) AS no_published_by,
			count(*) FILTER (WHERE ${CLASS_SQL} = 'B4' AND ${IS_RELEASED_STATUS}) AS published_with_reason,
			count(*) FILTER (WHERE ${CLASS_SQL} = 'B3' AND NOT ${IS_RELEASED_STATUS}) AS b3_draft,
			count(*) FILTER (WHERE ${CLASS_SQL} = 'B4' AND ${VALID_SNAPSHOT}) AS b4_usable,
			count(*) FILTER (WHERE ${CLASS_SQL} = 'B4' AND NOT ${VALID_SNAPSHOT}) AS b4_unusable,
			count(*) FILTER (WHERE ${CLASS_SQL} IN ('B2', 'B4') AND (c."publishedAt" IS NOT NULL OR c."publishedById" IS NOT NULL)) AS draft_with_stamps,
			count(*) FILTER (WHERE ${CLASS_SQL} = 'B3' AND ${IS_RELEASED_STATUS}) AS b3_published,
			count(*) FILTER (WHERE c."pdfUrl" IS NOT NULL) AS pdf,
			count(*) FILTER (WHERE c."emailSentAt" IS NOT NULL) AS email,
			count(*) FILTER (WHERE c."smsSentAt" IS NOT NULL) AS sms
		FROM "ReportCard" c`);
	const { rows: [terms] } = await db.query<Record<string, string | null>>(`
		SELECT count(*) AS terms, coalesce(max(n), 0) AS largest FROM (
			SELECT c."termId", count(*) AS n FROM "ReportCard" c WHERE ${NO_REVISION} AND ${VALID_SNAPSHOT} GROUP BY c."termId"
		) x`);
	const { rows: sample } = await db.query<{ id: string; termId: string; status: string; reason: UnclassifiedReason }>(`
		SELECT c."id", c."termId", c."status"::text AS status,
			CASE WHEN c."unpublishReason" IS NOT NULL THEN (CASE WHEN ${EMPTY_SNAPSHOT} THEN 'b4_snapshot_missing' ELSE 'b4_snapshot_invalid' END)
				WHEN ${EMPTY_SNAPSHOT} THEN 'published_without_snapshot' ELSE 'snapshot_invalid' END AS reason
		FROM "ReportCard" c
		WHERE ${NO_REVISION} AND (c."unpublishReason" IS NOT NULL AND NOT ${VALID_SNAPSHOT}
			OR c."unpublishReason" IS NULL AND ((${EMPTY_SNAPSHOT} AND ${IS_RELEASED_STATUS}) OR (NOT ${EMPTY_SNAPSHOT} AND NOT ${VALID_SNAPSHOT})))
		ORDER BY c."termId", c."id" LIMIT ${UNCLASSIFIED_SAMPLE}`);
	const n = (v: string | null | undefined) => Number(v ?? 0);
	return {
		totalCards: n(t.total), alreadyHaveRevisions: n(t.migrated),
		B1: n(t.b1), B2: n(t.b2), B3: n(t.b3), B4: n(t.b4), invalid: n(t.invalid), b3Draft: n(t.b3_draft), b4Backfillable: n(t.b4_usable), b4Unusable: n(t.b4_unusable),
		termsToBackfill: n(terms.terms), maxCardsPerTerm: n(terms.largest), snapshotBytes: n(t.bytes),
		anomalies: {
			releasedWithoutPublishedAt: n(t.no_published_at), releasedWithoutPublishedById: n(t.no_published_by),
			publishedWithUnpublishReason: n(t.published_with_reason), draftWithPublicationStamps: n(t.draft_with_stamps),
			b3PublishedOrSent: n(t.b3_published),
		},
		legacyColumns: { pdfUrl: n(t.pdf), emailSentAt: n(t.email), smsSentAt: n(t.sms) },
		unclassified: sample.map(r => ({ cardId: r.id, termId: r.termId, status: r.status, reason: r.reason })),
		unclassifiedTotal: n(t.invalid) + n(t.b3_published) + n(t.b4_unusable),
	};
}

export interface TermBatchResult {
	termId: string;
	released: number;
	drafts: number;
	releasedPointersSet: number;
	openPointersSet: number;
	ms: number;
}
export interface BackfillReport {
	termsProcessed: number;
	released: number;
	drafts: number;
	releasedPointersSet: number;
	openPointersSet: number;
	batches: TermBatchResult[];
}
export class BackfillFailedError extends Error {
	constructor(readonly termId: string, readonly completed: BackfillReport, readonly original: unknown) {
		super(`report card backfill failed on term ${termId} after ${completed.termsProcessed} completed term(s): ${original instanceof Error ? original.message : String(original)}`);
		this.name = "BackfillFailedError";
	}
}

const INSERT_REVISIONS = `
	WITH ins AS (
		INSERT INTO "ReportCardRevision" ("id", "reportCardId", "revisionNumber", "status", "origin", "snapshot", "sourceFingerprint",
			"teacherRemark", "principalRemark", "totalScore", "averageScore", "position", "totalStudents",
			"createdById", "createdAt", "releasedById", "releasedAt")
		SELECT gen_random_uuid()::text, c."id", 1,
			CASE WHEN ${IS_RELEASED_STATUS} AND c."unpublishReason" IS NULL THEN 'released' ELSE 'draft' END,
			'${BACKFILL_ORIGIN}', c."snapshot",
			ARRAY(SELECT jsonb_array_elements_text(c."snapshot"->'fingerprint')),
			c."teacherRemark", c."principalRemark", c."totalScore", c."averageScore", c."position", c."totalStudents",
			c."generatedById", coalesce(c."generatedAt", c."createdAt"),
			CASE WHEN ${IS_RELEASED_STATUS} AND c."unpublishReason" IS NULL THEN c."publishedById" END,
			CASE WHEN ${IS_RELEASED_STATUS} AND c."unpublishReason" IS NULL THEN c."publishedAt" END
		FROM "ReportCard" c
		WHERE c."termId" = $1 AND ${VALID_SNAPSHOT} AND ${NO_REVISION}
		ORDER BY c."id"
		FOR UPDATE OF c
		ON CONFLICT ("reportCardId", "revisionNumber") DO NOTHING
		RETURNING "status"
	)
	SELECT "status", count(*)::int AS n FROM ins GROUP BY "status"`;

const SET_RELEASED_POINTERS = `
	UPDATE "ReportCard" c SET "releasedRevisionId" = r."id"
	FROM "ReportCardRevision" r
	WHERE c."termId" = $1 AND c."releasedRevisionId" IS NULL
		AND r."reportCardId" = c."id" AND r."revisionNumber" = 1 AND r."origin" = '${BACKFILL_ORIGIN}' AND r."status" = 'released'`;
const SET_OPEN_POINTERS = `
	UPDATE "ReportCard" c SET "openRevisionId" = r."id"
	FROM "ReportCardRevision" r
	WHERE c."termId" = $1 AND c."openRevisionId" IS NULL
		AND r."reportCardId" = c."id" AND r."revisionNumber" = 1 AND r."origin" = '${BACKFILL_ORIGIN}' AND r."status" = 'draft'`;

export async function backfillTerm(db: SqlRunner, termId: string): Promise<TermBatchResult> {
	const started = Date.now();
	return db.transaction(async tx => {
		const { rows } = await tx.query<{ status: string; n: number }>(INSERT_REVISIONS, [termId]);
		const released = await tx.query(SET_RELEASED_POINTERS, [termId]);
		const open = await tx.query(SET_OPEN_POINTERS, [termId]);
		return {
			termId,
			released: rows.find(r => r.status === "released")?.n ?? 0,
			drafts: rows.find(r => r.status === "draft")?.n ?? 0,
			releasedPointersSet: released.rowCount ?? 0,
			openPointersSet: open.rowCount ?? 0,
			ms: Date.now() - started,
		};
	});
}

export interface BackfillOptions { termIds?: string[] }

export async function backfill(db: SqlRunner, options: BackfillOptions = {}): Promise<BackfillReport> {
	const { rows } = await db.query<{ termId: string }>(`
		SELECT DISTINCT c."termId" FROM "ReportCard" c
		WHERE ${VALID_SNAPSHOT} AND (${NO_REVISION}
			OR (c."releasedRevisionId" IS NULL AND EXISTS (SELECT 1 FROM "ReportCardRevision" r WHERE r."reportCardId" = c."id" AND r."revisionNumber" = 1 AND r."origin" = '${BACKFILL_ORIGIN}' AND r."status" = 'released'))
			OR (c."openRevisionId" IS NULL AND EXISTS (SELECT 1 FROM "ReportCardRevision" r WHERE r."reportCardId" = c."id" AND r."revisionNumber" = 1 AND r."origin" = '${BACKFILL_ORIGIN}' AND r."status" = 'draft')))
		ORDER BY c."termId"`);
	const wanted = options.termIds ? new Set(options.termIds) : null;
	const report: BackfillReport = { termsProcessed: 0, released: 0, drafts: 0, releasedPointersSet: 0, openPointersSet: 0, batches: [] };
	for (const { termId } of rows) {
		if (wanted && !wanted.has(termId)) continue;
		let batch: TermBatchResult;
		try { batch = await backfillTerm(db, termId); }
		catch (error) { throw new BackfillFailedError(termId, report, error); }
		report.batches.push(batch);
		report.termsProcessed++;
		report.released += batch.released; report.drafts += batch.drafts;
		report.releasedPointersSet += batch.releasedPointersSet; report.openPointersSet += batch.openPointersSet;
	}
	return report;
}

export interface ReconcileCheck { name: string; ok: boolean; count: number; expected: number; detail: string }
export interface ReconcileReport { ok: boolean; checks: ReconcileCheck[]; contentDrift: number; b3Remaining: number; b3DraftRemaining: number; b4Unusable: number }

export async function reconcile(db: SqlClient): Promise<ReconcileReport> {
	const { rows: [r] } = await db.query<Record<string, string>>(`
		SELECT
			count(*) FILTER (WHERE ${VALID_SNAPSHOT} AND ${NO_REVISION}) AS unmigrated,
			count(*) FILTER (WHERE ${VALID_SNAPSHOT} AND c."releasedRevisionId" IS NULL AND c."openRevisionId" IS NULL) AS no_pointer,
			count(*) FILTER (WHERE ${VALID_SNAPSHOT} AND ${IS_RELEASED_STATUS} AND c."unpublishReason" IS NULL
				AND EXISTS (SELECT 1 FROM "ReportCardRevision" r WHERE r."reportCardId" = c."id" AND r."revisionNumber" = 1 AND r."origin" = '${BACKFILL_ORIGIN}')) AS b1_cards,
			count(*) FILTER (WHERE ${VALID_SNAPSHOT} AND NOT (${IS_RELEASED_STATUS} AND c."unpublishReason" IS NULL)
				AND EXISTS (SELECT 1 FROM "ReportCardRevision" r WHERE r."reportCardId" = c."id" AND r."revisionNumber" = 1 AND r."origin" = '${BACKFILL_ORIGIN}')) AS draft_cards,
			count(*) FILTER (WHERE ${IS_RELEASED_STATUS} AND (c."unpublishReason" IS NOT NULL OR NOT ${VALID_SNAPSHOT}
				OR NOT EXISTS (SELECT 1 FROM "ReportCardRevision" r WHERE r."id" = c."releasedRevisionId" AND r."reportCardId" = c."id" AND r."status" = 'released'))) AS published_unresolved,
			count(*) FILTER (WHERE ${EMPTY_SNAPSHOT} AND ${NO_REVISION} AND c."unpublishReason" IS NULL) AS b3_remaining,
			count(*) FILTER (WHERE ${NO_REVISION} AND c."unpublishReason" IS NOT NULL AND NOT ${VALID_SNAPSHOT}) AS b4_unusable,
			count(*) FILTER (WHERE ${EMPTY_SNAPSHOT} AND ${NO_REVISION} AND c."unpublishReason" IS NULL AND NOT ${IS_RELEASED_STATUS}) AS b3_draft_remaining
		FROM "ReportCard" c`);
	const { rows: [v] } = await db.query<Record<string, string>>(`
		SELECT
			count(*) FILTER (WHERE r."origin" = '${BACKFILL_ORIGIN}' AND r."status" = 'released') AS released_revs,
			count(*) FILTER (WHERE r."origin" = '${BACKFILL_ORIGIN}' AND r."status" = 'draft') AS draft_revs,
			count(*) FILTER (WHERE r."status" = 'released' AND NOT EXISTS (SELECT 1 FROM "ReportCard" c WHERE c."id" = r."reportCardId" AND c."releasedRevisionId" = r."id")) AS released_unpointed,
			count(*) FILTER (WHERE r."status" IN ('draft', 'submitted', 'under_review', 'returned', 'approved') AND NOT EXISTS (SELECT 1 FROM "ReportCard" c WHERE c."id" = r."reportCardId" AND c."openRevisionId" = r."id")) AS open_unpointed,
			count(*) FILTER (WHERE r."origin" = '${BACKFILL_ORIGIN}' AND (r."submittedAt" IS NOT NULL OR r."submittedById" IS NOT NULL OR r."approvedAt" IS NOT NULL OR r."approvedById" IS NOT NULL
				OR r."releaseId" IS NOT NULL OR r."contentHash" IS NOT NULL OR r."templateVersionId" IS NOT NULL OR r."brandingSnapshotId" IS NOT NULL)) AS invented
		FROM "ReportCardRevision" r`);
	const { rows: [a] } = await db.query<Record<string, string>>(`
		SELECT count(*) AS n FROM "ReportCardAction" a JOIN "ReportCardRevision" r ON r."id" = a."revisionId" WHERE r."origin" = '${BACKFILL_ORIGIN}' AND a."action" IN ('submit', 'approve', 'release', 'claim')`);
	const { rows: [d] } = await db.query<Record<string, string>>(`
		SELECT count(*) AS n FROM "ReportCardRevision" r JOIN "ReportCard" c ON c."id" = r."reportCardId"
		WHERE r."origin" = '${BACKFILL_ORIGIN}' AND r."revisionNumber" = 1 AND r."snapshot" IS DISTINCT FROM c."snapshot"`);
	const n = (x: string | undefined) => Number(x ?? 0);
	const check = (name: string, count: number, expected: number, detail: string): ReconcileCheck => ({ name, ok: count === expected, count, expected, detail });
	const checks = [
		check("unmigrated_valid_cards", n(r.unmigrated), 0, "cards with a valid snapshot and no revision"),
		check("valid_cards_without_pointer", n(r.no_pointer), 0, "cards with a valid snapshot whose released and open pointers are both NULL"),
		check("released_revisions_match_b1", n(v.released_revs), n(r.b1_cards), "backfilled released revisions equal published/sent cards that were backfilled"),
		check("open_revisions_match_drafts", n(v.draft_revs), n(r.draft_cards), "backfilled draft revisions equal draft/generated cards that were backfilled"),
		check("published_without_released_revision", n(r.published_unresolved), 0, "published/sent cards that are B3, have an invalid snapshot, have an unpublishReason (B4), or have no valid released revision, whatever pointer exists: remediate, then re-run"),
		check("released_revisions_unpointed", n(v.released_unpointed), 0, "released revisions not named by their card's releasedRevisionId"),
		check("open_revisions_unpointed", n(v.open_unpointed), 0, "open revisions not named by their card's openRevisionId"),
		check("invented_provenance", n(v.invented), 0, "backfilled revisions carrying submission, approval, release id, hash, template or branding data"),
		check("invented_actions", n(a.n), 0, "submit/approve/release/claim actions on backfilled revisions"),
	];
	return { ok: checks.every(c => c.ok), checks, contentDrift: n(d.n), b3Remaining: n(r.b3_remaining), b3DraftRemaining: n(r.b3_draft_remaining), b4Unusable: n(r.b4_unusable) };
}
