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

/**
 * One enrolment is changed (status, class). The enrolment row is locked FIRST so its class cannot change under us. Then its current
 * class/term and every class it moves to (`alsoClassIds`, same term) are locked TOGETHER, in canonical order. Returns the current class and term.
 */
export async function lockReportSourcesSharedForEnrolment(db: LockDb, enrolmentId: string, alsoClassIds: string[] = []): Promise<ReportSourceKey | null> {
	const rows = await db.$queryRaw<ReportSourceKey[]>(Prisma.sql`SELECT "classId", "termId" FROM "Enrolment" WHERE "id" = ${enrolmentId} FOR UPDATE`);
	if (rows.length === 0) return null;
	await acquire(db, "shared", [rows[0], ...alsoClassIds.map(classId => ({ classId, termId: rows[0].termId }))]);
	return rows[0];
}

/** Enrolments of some students in one term are changed together (closing a term): the classes they are in now. */
export async function lockReportSourcesSharedForEnrolments(db: LockDb, termId: string, studentIds: string[]): Promise<void> {
	await lockReportSourcesSharedForSources(db, { completing: { termId, studentIds } });
}

/** Several kinds of key for ONE transaction, merged and locked in a single canonical pass (a promotion: new-term classes and the classes being closed). */
export async function lockReportSourcesSharedForSources(db: LockDb, sources: { keys?: ReportSourceKey[]; completing?: { termId: string; studentIds: string[] } }): Promise<void> {
	const all: ReportSourceKey[] = [...(sources.keys ?? [])];
	const c = sources.completing;
	if (c && c.studentIds.length > 0)
		all.push(...await db.$queryRaw<ReportSourceKey[]>(Prisma.sql`SELECT "classId", "termId" FROM "Enrolment" WHERE "termId" = ${c.termId} AND "studentId" = ANY(${[...new Set(c.studentIds)]}::text[])`));
	await acquire(db, "shared", all);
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
 * class it releases (a card that changed class after the first statement would otherwise be released unlocked), and releaseDrafts re-checks it.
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
