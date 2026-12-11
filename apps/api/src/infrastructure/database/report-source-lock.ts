/*
|--------------------------------------------------------------------------
| REPORT SOURCE LOCK (REM-010, design R2.1 section 8.3)
| A report card is built from a class's sources for one term: its published/locked mark sheets, its class subjects and its class
| list. One transaction-scoped advisory lock per (class, term) keeps a release from interleaving with a change to those sources:
|   - every WRITER of a source takes the SHARED lock inside its transaction, before it reads or writes the source rows
|     (writers never wait for each other);
|   - a RELEASE takes the EXCLUSIVE lock as its first statement, so it waits for writers already running and blocks new ones
|     until it commits. It then recomputes the source fingerprint inside the same transaction.
| Both calls MUST run inside a transaction: an *_xact_ lock taken outside one is released at the end of the statement.
| They use $executeRaw: pg_advisory_xact_lock returns void, which the Prisma pg adapter cannot read back through $queryRaw (PR #101).
| Keys: hashtextextended('report-sources:' || classId || ':' || termId, 0). Class ids are UUIDs, so tenants sharing the database
| only share contention, never correctness.
|--------------------------------------------------------------------------
*/
export interface RawExecutor {
    $executeRaw(query: TemplateStringsArray, ...values: unknown[]): Promise<number>;
}

export interface SourceKey { classId: string; termId: string }

export const reportSourceKey = (k: SourceKey): string => `report-sources:${k.classId}:${k.termId}`;

/** The distinct keys in a stable order (so two writers that lock several classes always take them in the same order). */
export function distinctSourceKeys(keys: Array<SourceKey | null | undefined>): SourceKey[] {
    const by = new Map<string, SourceKey>();
    for (const k of keys) if (k && k.classId && k.termId) by.set(reportSourceKey(k), { classId: k.classId, termId: k.termId });
    return [...by.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, k]) => k);
}

/** Writers: take the shared lock for every (class, term) whose sources this transaction changes. */
export async function lockReportSourcesShared(tx: RawExecutor, keys: Array<SourceKey | null | undefined>): Promise<void> {
    for (const k of distinctSourceKeys(keys)) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${reportSourceKey(k)}::text, 0))`;
    }
}

/** Release: take the exclusive lock for one (class, term). */
export async function lockReportSourcesExclusive(tx: RawExecutor, key: SourceKey): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${reportSourceKey(key)}::text, 0))`;
}
