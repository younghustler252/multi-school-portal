import { getTenantClient, withTenantTransaction } from "../../../infrastructure/database/prisma/prisma.client";

/*
| ADMISSION LOCK (R2.4 W4). A per-school limit is "count, then write"; without this, concurrent requests all pass the count and all write.
| `fn` runs in one transaction holding an advisory lock keyed by the school schema and `name`, so the next holder counts only after this one has committed.
| Every repository call inside joins the transaction. Keep `fn` short: no rendering, storage or queue calls.
*/
export const withAdmissionLock = <T>(name: "report-documents" | "report-exports", fn: () => Promise<T>): Promise<T> =>
	withTenantTransaction(async () => {
		// $executeRaw: the lock function returns void, which the driver adapter cannot read as a result row.
		await getTenantClient().$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':' || $1::text, 0))`, name);
		return fn();
	});
