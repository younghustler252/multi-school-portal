import { randomUUID } from "node:crypto";
import { getTenantClient } from "../../../infrastructure/database/prisma/prisma.client";
import { withAdmissionLock } from "./admission-lock";

export type DocumentState = "pending" | "ready" | "failed";
export interface ReportDocumentRow {
	id: string; revisionId: string; kind: "single"; state: DocumentState; templateVersionId: string | null; brandingSnapshotId: string | null; renderVersion: string;
	objectKey: string | null; sha256: string | null; byteSize: number | null; attempts: number; lastError: string | null; leaseUntil: Date | null;
	requestedById: string | null; requestedAt: Date; readyAt: Date | null;
}
const COLS = `"id","revisionId","kind","state","templateVersionId","brandingSnapshotId","renderVersion","objectKey","sha256","byteSize","attempts","lastError","leaseUntil","requestedById","requestedAt","readyAt"`;

/*
| DATA ACCESS FOR THE ISSUED INDIVIDUAL PDF (W3). Parameterised SQL (the committed Prisma client does not know this table). Methods use getTenantClient(), so they
| join a transaction when one is open. The database refuses any change to a 'ready' row and any delete (report_document_guard), so write-once does not rely on this code.
*/
export class ReportDocumentsRepository {
	private get db() { return getTenantClient(); }
	private async one(sql: string, ...p: unknown[]): Promise<ReportDocumentRow | null> { return (await this.db.$queryRawUnsafe<ReportDocumentRow[]>(sql, ...p))[0] ?? null; }

	/** Serialises this school's admission and claim decisions (see admission-lock). */
	withAdmissionLock<T>(fn: () => Promise<T>): Promise<T> { return withAdmissionLock("report-documents", fn); }

	async recordAdmission(documentId: string, at: Date): Promise<void> {
		await this.db.$executeRawUnsafe(`INSERT INTO "ReportDocumentAdmission" ("id","documentId","admittedAt") VALUES ($1,$2,$3)`, randomUUID(), documentId, at);
	}

	byRevision(revisionId: string) { return this.one(`SELECT ${COLS} FROM "ReportDocument" WHERE "revisionId" = $1 AND "kind" = 'single'`, revisionId); }
	byId(id: string) { return this.one(`SELECT ${COLS} FROM "ReportDocument" WHERE "id" = $1`, id); }

	/** Creates the pending row, or returns the one that already exists (concurrent requests share it). */
	async createPending(d: { revisionId: string; templateVersionId: string | null; brandingSnapshotId: string | null; renderVersion: string; requestedById: string | null }): Promise<{ row: ReportDocumentRow; created: boolean }> {
		const inserted = await this.one(
			`INSERT INTO "ReportDocument" ("id","revisionId","kind","state","templateVersionId","brandingSnapshotId","renderVersion","requestedById","requestedAt","updatedAt") VALUES ($1,$2,'single','pending',$3,$4,$5,$6,$7,$7)
			 ON CONFLICT ("revisionId","kind") DO NOTHING RETURNING ${COLS}`, randomUUID(), d.revisionId, d.templateVersionId, d.brandingSnapshotId, d.renderVersion, d.requestedById, new Date());
		if (inserted) return { row: inserted, created: true };
		return { row: (await this.byRevision(d.revisionId))!, created: false };
	}

	/** A failed document is asked for again: back to pending (compare-and-set, so two requests re-queue it once). */
	async requeueFailed(id: string): Promise<boolean> {
		return (await this.db.$executeRawUnsafe(`UPDATE "ReportDocument" SET "state"='pending', "lastError"=NULL, "leaseUntil"=NULL, "updatedAt"=$2 WHERE "id"=$1 AND "state"='failed'`, id, new Date())) === 1;
	}

	/** Worker claim: only a pending document whose lease is free or lapsed; counts the attempt. */
	claim(id: string, leaseMs: number, now: Date) {
		return this.one(`UPDATE "ReportDocument" SET "leaseUntil" = $3, "attempts" = "attempts" + 1, "updatedAt" = $2 WHERE "id" = $1 AND "state" = 'pending' AND ("leaseUntil" IS NULL OR "leaseUntil" < $2) RETURNING ${COLS}`, id, now, new Date(now.getTime() + leaseMs));
	}
	async markReady(id: string, f: { objectKey: string; sha256: string; byteSize: number }, now: Date): Promise<boolean> {
		return (await this.db.$executeRawUnsafe(`UPDATE "ReportDocument" SET "state"='ready', "objectKey"=$2, "sha256"=$3, "byteSize"=$4, "readyAt"=$5, "leaseUntil"=NULL, "lastError"=NULL, "updatedAt"=$5 WHERE "id"=$1 AND "state"='pending'`, id, f.objectKey, f.sha256, f.byteSize, now)) === 1;
	}
	async markFailed(id: string, error: string): Promise<void> {
		await this.db.$executeRawUnsafe(`UPDATE "ReportDocument" SET "state"='failed', "lastError"=$2, "leaseUntil"=NULL, "updatedAt"=$3 WHERE "id"=$1 AND "state"='pending'`, id, error.slice(0, 300), new Date());
	}
	async releaseLease(id: string, error: string | null): Promise<void> {
		await this.db.$executeRawUnsafe(`UPDATE "ReportDocument" SET "leaseUntil"=NULL, "lastError"=$2, "updatedAt"=$3 WHERE "id"=$1 AND "state"='pending'`, id, error, new Date());
	}
	private async count(sql: string, ...p: unknown[]): Promise<number> { return Number((await this.db.$queryRawUnsafe<Array<{ n: bigint | number }>>(sql, ...p))[0].n); }
	countPending() { return this.count(`SELECT COUNT(*) AS n FROM "ReportDocument" WHERE "state"='pending'`); }
	countActive(now: Date) { return this.count(`SELECT COUNT(*) AS n FROM "ReportDocument" WHERE "state"='pending' AND "leaseUntil" > $1`, now); }
	countAdmittedSince(since: Date) { return this.count(`SELECT COUNT(*) AS n FROM "ReportDocumentAdmission" WHERE "admittedAt" >= $1`, since); }
	/** Pending documents nobody is working on (lease free or lapsed), oldest first: what the bounded sweep re-dispatches. */
	async orphans(now: Date, olderThan: Date, limit: number): Promise<ReportDocumentRow[]> {
		return this.db.$queryRawUnsafe<ReportDocumentRow[]>(`SELECT ${COLS} FROM "ReportDocument" WHERE "state"='pending' AND ("leaseUntil" IS NULL OR "leaseUntil" < $1) AND "updatedAt" < $2 ORDER BY "updatedAt" LIMIT $3`, now, olderThan, limit);
	}
}
