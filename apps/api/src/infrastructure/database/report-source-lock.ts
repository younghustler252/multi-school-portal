import { Prisma } from "../../generated/tenant";

/*
|--------------------------------------------------------------------------
| REPORT SOURCE LOCK (R2.2 piece 5, REM-010)
|
| WHY. A report card is built from three kinds of source data of ONE class and ONE term: the published mark sheets, the set of
| class subjects, and the class list (who is enrolled). Releasing a class's report cards must see ONE consistent version of all
| three. A source change that commits between "the release read the sheets" and "the release committed" would put a mixed or
| stale source set in front of families.
|
| THE PROTOCOL (one PostgreSQL advisory lock per class/term, transaction-scoped):
|   key       = hashtextextended('report-sources:' || classId || ':' || termId, 0)
|   writers   : every code path that changes report source data takes the SHARED lock, in the same tenant transaction as the write
|               and before it reads or writes the source data. Writers do not block each other.
|   release   : takes the EXCLUSIVE lock as its first database statement (ReportCardRevisionsRepository.lockSourcesForRelease)
|               and keeps it until it commits. It waits for in-flight writers, and writers wait for it.
| Result: either the writer commits first (release then reads the changed source and fails the staleness check), or the release
| commits first and the writer proceeds afterwards (the cards it affects are then flagged / withdrawn by the normal rules).
|
| RULES FOR THIS FILE
|   - The key text is built in SQL, here and nowhere else. Never rebuild 'report-sources:' in another module.
|   - pg_advisory_xact_lock* return void: they are called with $executeRaw, never $queryRaw (the pg driver adapter cannot read a void column).
|   - Locks are transaction-scoped. There is no session-level lock and no unlock. Call these inside withTenantTransaction / $transaction.
|   - Several keys are taken in ONE canonical order (classId, then termId; code-unit compare), each as its own awaited statement.
|   - A transaction takes every key it needs in its FIRST lock call (or one lockReportSourcesSharedForSources call); later calls only repeat held keys.
|
| NEW SOURCE WRITER? Take the shared lock first, then add the entry point to tests/report-cards/source-writers.inventory.ts.
| The architecture test (tests/report-cards/source-lock.architecture.test.ts) fails for a writer that is missing from the inventory.
|--------------------------------------------------------------------------
*/

export const REPORT_SOURCE_LOCK_PREFIX = "report-sources:";

export interface ReportSourceKey { classId: string; termId: string }
/** The transaction (or tenant client) the lock is taken on. */
export type LockDb = Pick<Prisma.TransactionClient, "$executeRaw" | "$queryRaw">;

type Mode = "shared" | "exclusive";
const fn = (mode: Mode) => Prisma.raw(mode === "shared" ? "pg_advisory_xact_lock_shared" : "pg_advisory_xact_lock");

/** THE canonical order of every multi-key acquisition: classId, then termId, compared by code unit (not by database collation). */
export const compareReportSourceKeys = (a: ReportSourceKey, b: ReportSourceKey) => (a.classId < b.classId ? -1 : a.classId > b.classId ? 1 : a.termId < b.termId ? -1 : a.termId > b.termId ? 1 : 0);

/** Distinct keys in canonical order. */
export function canonicalReportSourceKeys(keys: ReportSourceKey[]): ReportSourceKey[] {
	const seen = new Map<string, ReportSourceKey>();
	for (const k of keys) if (k.classId && k.termId) seen.set(`${k.classId}\u0000${k.termId}`, { classId: k.classId, termId: k.termId });
	return [...seen.values()].sort(compareReportSourceKeys);
}

/**
 * The one place the key is built, and the one place locks are taken. The complete key set is resolved and sorted first, then each lock is
 * its own awaited statement, so the order of acquisition is the order of the sorted list. A single SELECT over an ordered subquery would
 * NOT guarantee that volatile lock calls run in that order. Acquiring a key this transaction already holds in the same mode never waits.
 */
async function acquire(db: LockDb, mode: Mode, keys: ReportSourceKey[]): Promise<void> {
	for (const k of canonicalReportSourceKeys(keys))
		await db.$executeRaw(Prisma.sql`SELECT ${fn(mode)}(hashtextextended('${Prisma.raw(REPORT_SOURCE_LOCK_PREFIX)}' || ${k.classId}::text || ':' || ${k.termId}::text, 0))`);
}

/* ── writers: SHARED ── */

/**
 * Source writers that know the class and term (a sheet, a class subject being created, an enrolment being created).
 * RULE: one transaction takes ALL the keys it will need in its FIRST lock call. A later call may only repeat keys already held, because
 * a key that sorts before one already held would break the global order (use lockReportSourcesSharedForSources to combine key kinds).
 */
export async function lockReportSourcesShared(db: LockDb, keys: ReportSourceKey[]): Promise<void> {
	await acquire(db, "shared", keys);
}

/** Source writers that only know class subjects (update, remove, first sheet). */
export async function lockReportSourcesSharedForClassSubjects(db: LockDb, classSubjectIds: string[]): Promise<void> {
	const ids = [...new Set(classSubjectIds)];
	if (ids.length === 0) return;
	await acquire(db, "shared", await db.$queryRaw<ReportSourceKey[]>(Prisma.sql`SELECT "classId", "termId" FROM "ClassSubject" WHERE "id" = ANY(${ids}::text[])`));
}

/** A whole term for every class (term roll-over, seeding a term). */
export async function lockReportSourcesSharedForTerm(db: LockDb, termId: string): Promise<void> {
	const rows = await db.$queryRaw<Array<{ classId: string }>>(Prisma.sql`SELECT "id" AS "classId" FROM "Class"`);
	await acquire(db, "shared", rows.map(r => ({ classId: r.classId, termId })));
}

export interface LockedEnrolment extends ReportSourceKey { id: string; status: string }

/**
 * THE ENROLMENT WRITE ORDER (P5-02). Row locks and advisory locks are ONE ordered resource set; a transaction acquires, in this order and
 * never backwards:
 *   1. the enrolment ROW(S) it will change, `SELECT ... ORDER BY id FOR UPDATE` (a sorted scan is locked in output order),
 *   2. the COMPLETE shared source key set (the rows' own class/term, destinations, and any extra keys), canonical order, one lock per statement,
 *   3. class rows (lockClass), seat counts and every other read or write.
 * A transaction therefore never waits for an enrolment row while holding any source lock, so no cycle can pass through a row and a release's
 * exclusive key. `spec.ids` are named rows, `spec.completing` selects the ACTIVE enrolments of those students in a term (closing a term),
 * `spec.alsoClassIds` are destination classes in the term of the single named row, `spec.keys` are any other keys (e.g. promotion's new-term classes).
 */
export async function lockEnrolmentRowsThenSharedSources(db: LockDb, spec: { ids?: string[]; completing?: { termId: string; studentIds: string[] }; alsoClassIds?: string[]; keys?: ReportSourceKey[] }): Promise<LockedEnrolment[]> {
	const ids = [...new Set(spec.ids ?? [])], c = spec.completing, students = c ? [...new Set(c.studentIds)] : [];
	const conds: Prisma.Sql[] = [];
	if (ids.length) conds.push(Prisma.sql`"id" = ANY(${ids}::text[])`);
	if (c && students.length) conds.push(Prisma.sql`("termId" = ${c.termId} AND "studentId" = ANY(${students}::text[]) AND "status" = 'active')`);
	const rows = conds.length ? await db.$queryRaw<LockedEnrolment[]>(Prisma.sql`SELECT "id", "classId", "termId", "status"::text AS "status" FROM "Enrolment" WHERE ${Prisma.join(conds, " OR ")} ORDER BY "id" FOR UPDATE`) : [];
	const keys: ReportSourceKey[] = [...(spec.keys ?? []), ...rows.map(r => ({ classId: r.classId, termId: r.termId }))];
	if (ids.length === 1 && rows.length === 1) keys.push(...(spec.alsoClassIds ?? []).map(classId => ({ classId, termId: rows[0].termId })));
	await acquire(db, "shared", keys);
	return rows;
}

/** One enrolment row, then its current and destination classes (see lockEnrolmentRowsThenSharedSources). Null when the row does not exist. */
export async function lockReportSourcesSharedForEnrolment(db: LockDb, enrolmentId: string, alsoClassIds: string[] = []): Promise<LockedEnrolment | null> {
	return (await lockEnrolmentRowsThenSharedSources(db, { ids: [enrolmentId], alsoClassIds }))[0] ?? null;
}

/** The active enrolments of some students in one term are changed together (closing a term): those rows, then the classes they are in. */
export async function lockReportSourcesSharedForEnrolments(db: LockDb, termId: string, studentIds: string[]): Promise<void> {
	await lockEnrolmentRowsThenSharedSources(db, { completing: { termId, studentIds } });
}

/** Explicit keys merged with the classes of students being closed (a promotion), rows first. */
export async function lockReportSourcesSharedForSources(db: LockDb, sources: { keys?: ReportSourceKey[]; completing?: { termId: string; studentIds: string[] } }): Promise<void> {
	await lockEnrolmentRowsThenSharedSources(db, sources);
}

/**
 * The lock state of ONE transaction that changes enrolments. It makes the order above hard to violate: every enrolment row it will need must
 * be locked while it holds no source lock yet; once any source lock is held, a row that was not already locked here is refused (an Error,
 * a programming mistake, never a retry or a caught 40P01). Rows locked once are reused by update/move instead of being locked again.
 */
export class EnrolmentLockOrder {
	private sourceHeld = false;
	private readonly rows = new Map<string, LockedEnrolment | null>();
	private readonly covered = new Set<string>();   // class ids locked together with a cached row (its own and its destination)
	constructor(private readonly db: LockDb) {}

	/** Source keys with no row (seat counts for a new enrolment, imports). Allowed at any time. */
	async shared(keys: ReportSourceKey[]): Promise<void> { await lockReportSourcesShared(this.db, keys); this.sourceHeld = true; }

	/** One row and its complete key set (current + destination). Cached: asking again for the same row returns the locked row. */
	async enrolment(id: string, alsoClassIds: string[] = []): Promise<LockedEnrolment | null> {
		if (this.rows.has(id)) {
			const have = this.rows.get(id) ?? null;
			for (const classId of alsoClassIds) if (!this.covered.has(`${id}:${classId}`)) throw new Error(`P5-02: class ${classId} was not part of the lock set taken with enrolment ${id}; name every destination in the FIRST lockEnrolment call`);
			return have;
		}
		this.assertNoSourceHeld();
		const row = await lockReportSourcesSharedForEnrolment(this.db, id, alsoClassIds);
		this.rows.set(id, row); this.sourceHeld = true;
		for (const classId of [...alsoClassIds, ...(row ? [row.classId] : [])]) this.covered.add(`${id}:${classId}`);
		return row;
	}

	/** Several rows (the active enrolments of `students` in a term) plus extra keys, all rows first. */
	async sources(spec: { keys?: ReportSourceKey[]; completing?: { termId: string; studentIds: string[] } }): Promise<void> {
		this.assertNoSourceHeld();
		for (const r of await lockEnrolmentRowsThenSharedSources(this.db, spec)) this.rows.set(r.id, r);
		this.sourceHeld = true;
	}

	/** The students' enrolments in `termId` that are about to be closed. Rows already locked by sources() are reused; anything else must come first. */
	async completing(termId: string, studentIds: string[]): Promise<void> {
		if (this.sourceHeld) {
			const rows = await this.db.$queryRaw<Array<{ id: string }>>(Prisma.sql`SELECT "id" FROM "Enrolment" WHERE "termId" = ${termId} AND "studentId" = ANY(${[...new Set(studentIds)]}::text[]) AND "status" = 'active'`);
			for (const r of rows) if (!this.rows.has(r.id)) throw new Error(`P5-02: enrolment ${r.id} would be locked after a source lock; lock it first (tx.lockSources / tx.lockEnrolment)`);
			return;
		}
		await this.sources({ completing: { termId, studentIds } });
	}

	private assertNoSourceHeld() { if (this.sourceHeld) throw new Error("P5-02: an enrolment row must be locked before any source lock in the same transaction (row locks first, then the complete key set)"); }
}

/* ── release: EXCLUSIVE ── */

/** Exclusive locks on known keys, in canonical order (the same acquisition as the release; used by tooling and tests that act like a release). */
export async function lockReportSourcesExclusive(db: LockDb, keys: ReportSourceKey[]): Promise<void> {
	await acquire(db, "exclusive", keys);
}

/**
 * The release transaction's FIRST statement. It resolves the class and term of the requested report cards (key columns only, nothing else
 * is read) and takes ALL their exclusive locks in canonical order, so no readiness, fingerprint or card read comes before the lock.
 * Cards without a class cannot be released and are skipped.
 */
export async function lockReportSourcesExclusiveForCards(db: LockDb, cardIds: string[]): Promise<void> {
	const ids = [...new Set(cardIds)];
	if (ids.length === 0) return;
	await acquire(db, "exclusive", await db.$queryRaw<ReportSourceKey[]>(Prisma.sql`SELECT "classId", "termId" FROM "ReportCard" WHERE "id" = ANY(${ids}::text[]) AND "classId" IS NOT NULL`));
}

/**
 * Proof, from PostgreSQL itself, that THIS transaction holds the lock of a class/term in the given mode. The release checks it for every
 * class it releases (a card that changed class after the first statement would otherwise be released unlocked), and releaseApproved re-checks it.
 * pg_locks shows a bigint advisory key as two unsigned 32-bit halves (classid = high, objid = low, objsubid = 1).
 */
export async function holdsReportSourceLock(db: LockDb, key: ReportSourceKey, mode: Mode): Promise<boolean> {
	const want = mode === "shared" ? "ShareLock" : "ExclusiveLock";
	const rows = await db.$queryRaw<Array<{ n: number }>>(Prisma.sql`
		SELECT count(*)::int AS n
		  FROM pg_locks l, (SELECT hashtextextended('${Prisma.raw(REPORT_SOURCE_LOCK_PREFIX)}' || ${key.classId}::text || ':' || ${key.termId}::text, 0) AS key) k
		 WHERE l.locktype = 'advisory' AND l.objsubid = 1 AND l.granted AND l.pid = pg_backend_pid() AND l.mode = ${want}
		   AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
		   AND l.classid::bigint = ((k.key >> 32) & 4294967295)
		   AND l.objid::bigint   = (k.key & 4294967295)`);
	return (rows[0]?.n ?? 0) > 0;
}
