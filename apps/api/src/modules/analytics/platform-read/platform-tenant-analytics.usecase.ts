import type { Access } from "../../../foundation/access.service";
import { TenantAggregationUnavailableError } from "../tenant-aggregation/tenant-aggregation.errors";
import { runDefinitionVersionOrNull } from "./platform-read.version";
import { computeTenantView, isUnavailable, type TenantAnalyticsView } from "./platform-read.compute";
import type { PlatformReadSource } from "./platform-read.source";

/*
| GET /platform/analytics/tenant (R5.2 S6.4). Serves the PERSISTED read model: no tenant database is read on this path. Aggregate only:
| no school id, no per-school row, no export, no drill-down, no school filter (the route accepts no query at all).
| Audit: exactly one `platform.analytics.read` event per request that reached the data, written AFTER the read, route + outcome only
| (never a value, never a count), best-effort like every platform analytics read.
*/
interface AuditLike { log(params: Record<string, unknown>): Promise<void> }
interface Dependencies { platformReadSource: PlatformReadSource; auditService: AuditLike }
export interface RequestMeta { ipAddress?: string | undefined; userAgent?: string | undefined }
export const TENANT_READ_TIMEOUT_MS = 3_000;
export const TENANT_RETRY_AFTER_SECONDS = 30;

export class PlatformTenantAnalyticsUseCase {
    constructor(private readonly d: Dependencies) {}

    async execute(access: Access, meta: RequestMeta = {}, nowMs: number = Date.now()): Promise<TenantAnalyticsView & { generatedAt: string }> {
        let outcome: "success" | "error" = "error"; let errorCode: string | undefined;
        try {
            const data = await this.d.platformReadSource.load(TENANT_READ_TIMEOUT_MS);
            const view = computeTenantView({ nowMs, servedVersion: runDefinitionVersionOrNull(), ...data });
            if (isUnavailable(view)) {
                throw new TenantAggregationUnavailableError({
                    candidateSchools: view.coverage.candidateSchools, readSchools: 0, unreadableSchools: view.coverage.unreadableSchools,
                    notProvisionedSchools: view.coverage.notProvisionedSchools, complete: false,
                    unreadableByReason: { ...view.coverage.unreadableByReason, changed_during_request: 0 },
                }, TENANT_RETRY_AFTER_SECONDS);
            }
            outcome = "success";
            return { generatedAt: new Date(nowMs).toISOString(), ...view };
        } catch (e) {
            errorCode = typeof (e as { code?: unknown })?.code === "string" ? (e as { code: string }).code : "UNEXPECTED";
            throw e;
        } finally {
            try {
                await this.d.auditService.log({
                    userId: access.userId, schoolId: null, action: "platform.analytics.read", entity: "PlatformAnalytics", entityId: null, module: "analytics",
                    ipAddress: meta.ipAddress, userAgent: meta.userAgent,
                    newValue: { route: "tenant", outcome, ...(errorCode ? { errorCode } : {}) },
                });
            } catch { /* best-effort */ }
        }
    }
}
