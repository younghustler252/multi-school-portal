import { createHash, randomUUID } from "node:crypto";
import { getTenantClient } from "../../../infrastructure/database/prisma/prisma.client";

/*
| FROZEN PRESENTATION DATA (R2.4 W2). Template versions and branding snapshots are immutable rows (database triggers refuse UPDATE and DELETE).
| Identical content is stored once: the unique index on the content hash makes a repeat capture return the existing row.
| New tables are reached with parameterised SQL: the committed Prisma client does not know them (it is regenerated in CI, see the W2 note).
*/
export interface BrandingData {
	school: { name: string; logoUrl: string | null; motto: string | null; address: string | null };
	branding: { primaryColor: string; secondaryColor: string | null; stampUrl: string | null; signatureUrl: string | null };
	letterhead: { imageUrl: string; contentTopMm: number; contentBottomMm: number } | null;
}
export interface FrozenTemplate { id: string; templateKey: string; renderVersion: string; config: Record<string, unknown> }

/** Key-sorted JSON, so the same content always hashes the same. */
export function stableJson(v: unknown): string {
	if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
	if (v && typeof v === "object") return `{${Object.keys(v as object).sort().map(k => `${JSON.stringify(k)}:${stableJson((v as Record<string, unknown>)[k])}`).join(",")}}`;
	return JSON.stringify(v ?? null);
}
export const hashOf = (v: unknown): string => createHash("sha256").update(stableJson(v)).digest("hex");

export class ReportSnapshotsRepository {
	private get db() { return getTenantClient(); }

	async ensureTemplateVersion(templateKey: string, renderVersion: string, config: Record<string, unknown>): Promise<string> {
		const configHash = hashOf(config);
		await this.db.$executeRawUnsafe(
			`INSERT INTO "ReportTemplateVersion" ("id", "templateKey", "renderVersion", "config", "configHash") VALUES ($1, $2, $3, $4::jsonb, $5) ON CONFLICT ("templateKey", "renderVersion", "configHash") DO NOTHING`,
			randomUUID(), templateKey, renderVersion, JSON.stringify(config), configHash);
		const [row] = await this.db.$queryRawUnsafe<Array<{ id: string }>>(`SELECT "id" FROM "ReportTemplateVersion" WHERE "templateKey" = $1 AND "renderVersion" = $2 AND "configHash" = $3`, templateKey, renderVersion, configHash);
		return row.id;
	}

	async ensureBranding(data: BrandingData): Promise<string> {
		const contentHash = hashOf(data);
		await this.db.$executeRawUnsafe(`INSERT INTO "ReportBrandingSnapshot" ("id", "contentHash", "data") VALUES ($1, $2, $3::jsonb) ON CONFLICT ("contentHash") DO NOTHING`, randomUUID(), contentHash, JSON.stringify(data));
		const [row] = await this.db.$queryRawUnsafe<Array<{ id: string }>>(`SELECT "id" FROM "ReportBrandingSnapshot" WHERE "contentHash" = $1`, contentHash);
		return row.id;
	}

	async loadFrozen(templateVersionId: string, brandingSnapshotId: string): Promise<{ template: FrozenTemplate; branding: BrandingData } | null> {
		const [t] = await this.db.$queryRawUnsafe<FrozenTemplate[]>(`SELECT "id", "templateKey", "renderVersion", "config" FROM "ReportTemplateVersion" WHERE "id" = $1`, templateVersionId);
		const [b] = await this.db.$queryRawUnsafe<Array<{ data: BrandingData }>>(`SELECT "data" FROM "ReportBrandingSnapshot" WHERE "id" = $1`, brandingSnapshotId);
		return t && b ? { template: t, branding: b.data } : null;
	}
}
