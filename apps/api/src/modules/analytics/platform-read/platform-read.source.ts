import { prisma } from "../../../infrastructure/database/prisma/prisma.client";
import { runBoundedPlatformRead } from "../tenant-aggregation/platform-bounded-read";
import { readModelStore } from "../read-model/read-model.persistence";
import type { LastRun, StoredMetricRow } from "./platform-read.compute";

/*
| The ONLY database access of the S6.4 read path: the public database, one bounded read-only transaction, three short statements:
| the candidate COUNTS (School table, same population rule as the refresh: not deleted, active or suspended), the stored rows of schools
| that are provisioned candidates, and the last finished run. No tenant database, tenant pool or tenant context is touched on the request path.
| Rows are aggregated in memory by the pure compute step and never serialised.
*/
export interface PlatformReadSource {
    load(timeoutMs: number): Promise<{ candidateSchools: number; notProvisionedSchools: number; rows: StoredMetricRow[]; lastRun: LastRun }>;
}

interface RawRow { schoolId: string; metricKey: string; persona: "STAFF" | "STUDENT" | "GUARDIAN" | null; definitionVersion: number; value: number | null; asOf: Date | null; lastFailureReason: string | null }

export class PrismaPlatformReadSource implements PlatformReadSource {
    async load(timeoutMs: number) {
        return runBoundedPlatformRead<any, Awaited<ReturnType<PlatformReadSource["load"]>>>((fn, options) => prisma.$transaction(fn, options), { timeoutMs }, async (tx) => {
            const populationWhere = { deletedAt: null, status: { in: ["active", "suspended"] as ("active" | "suspended")[] } };
            const candidateSchools: number = await tx.school.count({ where: populationWhere });
            const notProvisionedSchools: number = await tx.school.count({ where: { ...populationWhere, OR: [{ schemaName: null }, { schemaProvisionedAt: null }] } });
            const rows = await tx.$queryRaw`
                SELECT m."schoolId", m."metricKey", m."persona", m."definitionVersion", m."value", m."asOf", m."lastFailureReason"
                FROM "AnalyticsSchoolMetric" m JOIN "School" s ON s."id" = m."schoolId"
                WHERE s."deletedAt" IS NULL AND s."status" IN ('active','suspended') AND s."schemaName" IS NOT NULL AND s."schemaProvisionedAt" IS NOT NULL` as RawRow[];
            const run = await readModelStore(tx).runs.findFirst({ where: { finishedAt: { not: null } }, orderBy: { finishedAt: "desc" }, select: { finishedAt: true, outcome: true } });
            return {
                candidateSchools, notProvisionedSchools,
                rows: rows.map(r => ({ schoolId: r.schoolId, metricKey: r.metricKey, persona: r.persona, definitionVersion: Number(r.definitionVersion), value: r.value === null ? null : Number(r.value), asOfMs: r.asOf === null ? null : new Date(r.asOf).getTime(), failureReason: r.lastFailureReason })),
                lastRun: { finishedAtMs: run?.finishedAt ? run.finishedAt.getTime() : null, outcome: run?.outcome ?? null },
            };
        });
    }
}
