import { randomUUID } from "node:crypto";
import { getTenantClient } from "../../../infrastructure/database/prisma/prisma.client";
import { withAdmissionLock } from "./admission-lock";

export type ExportState = "queued" | "running" | "ready" | "partial" | "failed" | "expired";
export type ItemState = "queued" | "running" | "ready" | "failed" | "skipped";
export interface ReportExportRow { id: string; requestedById: string; termId: string; state: ExportState; scopeAll: boolean; objectKey: string | null; sha256: string | null; byteSize: number | null; requestedAt: Date; terminalAt: Date | null; expiresAt: Date | null; artifactsDeletedAt: Date | null }
export interface ReportExportItemRow { id: string; exportId: string; classId: string; className: string; state: ItemState; cardCount: number; attempts: number; leaseUntil: Date | null; lastError: string | null; objectKey: string | null; sha256: string | null; byteSize: number | null }
const E = `"id","requestedById","termId","state","scopeAll","objectKey","sha256","byteSize","requestedAt","terminalAt","expiresAt","artifactsDeletedAt"`;
const I = `"id","exportId","classId","className","state","cardCount","attempts","leaseUntil","lastError","objectKey","sha256","byteSize"`;

/* DATA ACCESS FOR EXPORTS (W5). Status and metadata only: no report content is ever stored in these rows. Parameterised SQL with JS dates (see the documents repository). */
export class ReportExportsRepository {
	private get db() { return getTenantClient(); }
	private async rows<T>(sql: string, ...p: unknown[]): Promise<T[]> { return this.db.$queryRawUnsafe<T[]>(sql, ...p); }

	/** Serialises this school's export admission (see admission-lock). */
	withAdmissionLock<T>(fn: () => Promise<T>): Promise<T> { return withAdmissionLock("report-exports", fn); }

	async create(d: { requestedById: string; termId: string; scopeAll: boolean; classes: Array<{ id: string; name: string }> }): Promise<{ exportRow: ReportExportRow; items: ReportExportItemRow[] }> {
		const id = randomUUID(); const now = new Date();
		await this.db.$executeRawUnsafe(`INSERT INTO "ReportExport" ("id","requestedById","termId","state","scopeAll","requestedAt","updatedAt") VALUES ($1,$2,$3,'queued',$4,$5,$5)`, id, d.requestedById, d.termId, d.scopeAll, now);
		for (const c of d.classes) await this.db.$executeRawUnsafe(`INSERT INTO "ReportExportItem" ("id","exportId","classId","className","state","updatedAt") VALUES ($1,$2,$3,$4,'queued',$5)`, randomUUID(), id, c.id, c.name, now);
		return { exportRow: (await this.byId(id))!, items: await this.itemsOf(id) };
	}
	async byId(id: string) { return (await this.rows<ReportExportRow>(`SELECT ${E} FROM "ReportExport" WHERE "id"=$1`, id))[0] ?? null; }
	itemsOf(exportId: string) { return this.rows<ReportExportItemRow>(`SELECT ${I} FROM "ReportExportItem" WHERE "exportId"=$1 ORDER BY "className","classId"`, exportId); }
	async itemById(id: string) { return (await this.rows<ReportExportItemRow>(`SELECT ${I} FROM "ReportExportItem" WHERE "id"=$1`, id))[0] ?? null; }

	/** Exports a school has waiting or running (the tenant schema is the school). */
	async countLive(): Promise<number> { return Number((await this.rows<{ n: bigint }>(`SELECT COUNT(*) AS n FROM "ReportExport" WHERE "state" IN ('queued','running')`))[0].n); }

	/** Worker claim of one class item: only a queued item (or a running one whose lease lapsed). Counts the attempt. */
	async claimItem(id: string, now: Date, leaseMs: number): Promise<ReportExportItemRow | null> {
		const r = await this.rows<ReportExportItemRow>(`UPDATE "ReportExportItem" SET "state"='running', "attempts"="attempts"+1, "leaseUntil"=$3, "updatedAt"=$2 WHERE "id"=$1 AND ("state"='queued' OR ("state"='running' AND "leaseUntil" < $2)) RETURNING ${I}`, id, now, new Date(now.getTime() + leaseMs));
		if (r[0]) await this.db.$executeRawUnsafe(`UPDATE "ReportExport" SET "state"='running', "updatedAt"=$2 WHERE "id"=$1 AND "state"='queued'`, r[0].exportId, now);
		return r[0] ?? null;
	}
	/** Compare-and-set on the claim: only the attempt that still holds the item may complete it. */
	async finishItem(id: string, attempt: number, now: Date, o: { state: "ready"; cardCount: number; objectKey: string; sha256: string; byteSize: number } | { state: "skipped" } | { state: "failed"; lastError: string }): Promise<boolean> {
		const n = o.state === "ready"
			? await this.db.$executeRawUnsafe(`UPDATE "ReportExportItem" SET "state"='ready',"cardCount"=$3,"objectKey"=$4,"sha256"=$5,"byteSize"=$6,"leaseUntil"=NULL,"lastError"=NULL,"updatedAt"=$2 WHERE "id"=$1 AND "state"='running' AND "attempts"=$7`, id, now, o.cardCount, o.objectKey, o.sha256, o.byteSize, attempt)
			: o.state === "skipped"
				? await this.db.$executeRawUnsafe(`UPDATE "ReportExportItem" SET "state"='skipped',"leaseUntil"=NULL,"updatedAt"=$2 WHERE "id"=$1 AND "state"='running' AND "attempts"=$3`, id, now, attempt)
				: await this.db.$executeRawUnsafe(`UPDATE "ReportExportItem" SET "state"='failed',"lastError"=$3,"leaseUntil"=NULL,"updatedAt"=$2 WHERE "id"=$1 AND "state"='running' AND "attempts"=$4`, id, now, o.lastError, attempt);
		return n === 1;
	}
	async unfinished(exportId: string): Promise<number> { return Number((await this.rows<{ n: bigint }>(`SELECT COUNT(*) AS n FROM "ReportExportItem" WHERE "exportId"=$1 AND "state" IN ('queued','running')`, exportId))[0].n); }

	/** First finisher wins (compare-and-set on the live state); a second finisher changes nothing. */
	async settle(id: string, now: Date, o: { state: "ready" | "partial" | "failed"; objectKey: string | null; sha256: string | null; byteSize: number | null; expiresAt: Date }): Promise<boolean> {
		return (await this.db.$executeRawUnsafe(`UPDATE "ReportExport" SET "state"=$3,"objectKey"=$4,"sha256"=$5,"byteSize"=$6,"terminalAt"=$2,"expiresAt"=$7,"updatedAt"=$2 WHERE "id"=$1 AND "state" IN ('queued','running')`, id, now, o.state, o.objectKey, o.sha256, o.byteSize, o.expiresAt)) === 1;
	}

	/** Live exports whose classes are all done: finalisation did not complete. Least recently tried first. */
	finalisable(limit: number) { return this.rows<{ id: string }>(`SELECT e."id" FROM "ReportExport" e WHERE e."state" IN ('queued','running') AND NOT EXISTS (SELECT 1 FROM "ReportExportItem" i WHERE i."exportId"=e."id" AND i."state" IN ('queued','running')) ORDER BY e."updatedAt" LIMIT $1`, limit); }
	async touch(id: string, now: Date): Promise<void> { await this.db.$executeRawUnsafe(`UPDATE "ReportExport" SET "updatedAt"=$2 WHERE "id"=$1 AND "state" IN ('queued','running')`, id, now); }

	/** A ready class whose stored PDF is gone, on a still-live export: queued again, or failed when no attempt is left. */
	async requeueLost(item: ReportExportItemRow, now: Date, maxAttempts: number | null): Promise<void> {
		const spent = maxAttempts !== null && item.attempts >= maxAttempts;
		await this.db.$executeRawUnsafe(`UPDATE "ReportExportItem" SET "state"=$3,"lastError"=$4,"cardCount"=0,"objectKey"=NULL,"sha256"=NULL,"byteSize"=NULL,"updatedAt"=$2 WHERE "id"=$1 AND "state"='ready' AND "sha256"=$5 AND EXISTS (SELECT 1 FROM "ReportExport" e WHERE e."id"=$6 AND e."state" IN ('queued','running'))`, item.id, now, spent ? "failed" : "queued", spent ? "render_failed" : null, item.sha256, item.exportId);
	}

	/** Failed classes of a partial/failed export go back to the queue; the export is live again. Successful items are untouched. */
	async requeueFailed(exportId: string, now: Date, maxAttempts: number | null): Promise<ReportExportItemRow[]> {
		const moved = await this.rows<ReportExportItemRow>(`UPDATE "ReportExportItem" SET "state"='queued',"lastError"=NULL,"leaseUntil"=NULL,"updatedAt"=$2 WHERE "exportId"=$1 AND "state"='failed' AND ($3::int IS NULL OR "attempts" < $3) RETURNING ${I}`, exportId, now, maxAttempts);
		if (moved.length) await this.db.$executeRawUnsafe(`UPDATE "ReportExport" SET "state"='queued',"terminalAt"=NULL,"expiresAt"=NULL,"updatedAt"=$2 WHERE "id"=$1 AND "state" IN ('partial','failed')`, exportId, now);
		return moved;
	}

	/** Items whose worker vanished (lease lapsed) or that were never picked up: the sweep hands them out again. */
	staleItems(now: Date, olderThan: Date, limit: number) {
		return this.rows<ReportExportItemRow & { requestedState: string }>(`SELECT i.* FROM "ReportExportItem" i JOIN "ReportExport" e ON e."id"=i."exportId" WHERE e."state" IN ('queued','running') AND ((i."state"='running' AND i."leaseUntil" < $1) OR (i."state"='queued' AND i."updatedAt" < $2)) ORDER BY i."updatedAt" LIMIT $3`, now, olderThan, limit);
	}
	expirable(now: Date, limit: number) { return this.rows<ReportExportRow>(`SELECT ${E} FROM "ReportExport" WHERE "state" IN ('ready','partial','failed') AND "expiresAt" <= $1 AND "artifactsDeletedAt" IS NULL ORDER BY "expiresAt" LIMIT $2`, now, limit); }
	async markExpired(id: string, now: Date): Promise<void> {
		await this.db.$executeRawUnsafe(`UPDATE "ReportExport" SET "state"='expired',"objectKey"=NULL,"artifactsDeletedAt"=$2,"updatedAt"=$2 WHERE "id"=$1`, id, now);
		await this.db.$executeRawUnsafe(`UPDATE "ReportExportItem" SET "objectKey"=NULL,"updatedAt"=$2 WHERE "exportId"=$1`, id, now);
	}
}
