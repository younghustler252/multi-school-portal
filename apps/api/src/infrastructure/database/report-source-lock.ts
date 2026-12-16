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
|   - Several keys are always taken in sorted order, so two callers cannot deadlock on each other.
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

/** The one place the key is built. `source` yields rows (class_id, term_id); they are de-duplicated and locked in sorted order. */
function lockStatement(mode: Mode, source: Prisma.Sql): Prisma.Sql {
	return Prisma.sql`SELECT ${fn(mode)}(hashtextextended('${Prisma.raw(REPORT_SOURCE_LOCK_PREFIX)}' || k.class_id || ':' || k.term_id, 0)) FROM (SELECT DISTINCT s.class_id, s.term_id FROM (${source}) s ORDER BY 1, 2) k`;
}

const dedupe = (keys: ReportSourceKey[]) => {
	const seen = new Map<string, ReportSourceKey>();
	for (const k of keys) if (k.classId && k.termId) seen.set(`${k.classId}\u0000${k.termId}`, k);
	return [...seen.values()];
};

/* ── writers: SHARED ── */

/** Source writers that know the class and term (a sheet, a class subject being created, an enrolment being created). */
export async function lockReportSourcesShared(db: LockDb, keys: ReportSourceKey[]): Promise<void> {
	const list = dedupe(keys);
	if (list.length === 0) return;
	await db.$executeRaw(lockStatement("shared", Prisma.sql`SELECT * FROM unnest(${list.map(k => k.classId)}::text[], ${list.map(k => k.termId)}::text[]) AS t(class_id, term_id)`));
}

/** Source writers that only know class subjects (update, remove, first sheet): their class and term are read in the same statement that locks them. */
export async function lockReportSourcesSharedForClassSubjects(db: LockDb, classSubjectIds: string[]): Promise<void> {
	const ids = [...new Set(classSubjectIds)];
	if (ids.length === 0) return;
	await db.$executeRaw(lockStatement("shared", Prisma.sql`SELECT "classId" AS class_id, "termId" AS term_id FROM "ClassSubject" WHERE "id" = ANY(${ids}::text[])`));
}

/** A whole term for every class (term roll-over, seeding a term). */
export async function lockReportSourcesSharedForTerm(db: LockDb, termId: string): Promise<void> {
	await db.$executeRaw(lockStatement("shared", Prisma.sql`SELECT "id" AS class_id, ${termId}::text AS term_id FROM "Class"`));
}

/**
 * One enrolment is changed (status, class). The enrolment row is locked FIRST so its class cannot change under us, then the lock of its
 * class and term is taken. Returns the class and term so the caller may lock the class it moves to as well.
 */
export async function lockReportSourcesSharedForEnrolment(db: LockDb, enrolmentId: string): Promise<ReportSourceKey | null> {
	const rows = await db.$queryRaw<ReportSourceKey[]>(Prisma.sql`SELECT "classId", "termId" FROM "Enrolment" WHERE "id" = ${enrolmentId} FOR UPDATE`);
	if (rows.length === 0) return null;
	await lockReportSourcesShared(db, [rows[0]]);
	return rows[0];
}

/** Enrolments of some students in one term are changed together (closing a term): the classes they are in now. */
export async function lockReportSourcesSharedForEnrolments(db: LockDb, termId: string, studentIds: string[]): Promise<void> {
	if (studentIds.length === 0) return;
	await db.$executeRaw(lockStatement("shared", Prisma.sql`SELECT "classId" AS class_id, "termId" AS term_id FROM "Enrolment" WHERE "termId" = ${termId} AND "studentId" = ANY(${[...new Set(studentIds)]}::text[])`));
}

/* ── release: EXCLUSIVE ── */

/**
 * The release transaction's FIRST statement. It resolves the class and term of the requested report cards and takes their exclusive locks
 * in one statement (sorted), so no readiness, fingerprint or card read comes before the lock. Cards without a class cannot be released and are skipped.
 */
export async function lockReportSourcesExclusiveForCards(db: LockDb, cardIds: string[]): Promise<void> {
	const ids = [...new Set(cardIds)];
	if (ids.length === 0) return;
	await db.$executeRaw(lockStatement("exclusive", Prisma.sql`SELECT "classId" AS class_id, "termId" AS term_id FROM "ReportCard" WHERE "id" = ANY(${ids}::text[]) AND "classId" IS NOT NULL`));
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
