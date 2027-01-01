import type { TenantReadRunner } from "../tenant-aggregation/tenant-aggregation.ports";
import type { TenantCandidate } from "../tenant-aggregation/tenant-aggregation.ports";
import { readSchoolMetrics } from "../school-metrics/school-metric.readers";
import { toMetricValues, type SchoolMetricValue } from "../school-metrics/school-metric.readings";
import type { SchoolMetricsReader } from "./refresh.ports";

/**
 * Integrates the S6.2 reader with the existing S2 runner (read-only transaction, database-side statement timeout, tenant context).
 * The values are captured inside the callback and returned; the runner's own return value is a constant, so nothing tenant-derived
 * travels through the aggregator's number-record contract.
 */
export class PrismaSchoolMetricsReader implements SchoolMetricsReader {
    constructor(private readonly runner: TenantReadRunner) {}

    async read(candidate: TenantCandidate, limits: { perSchoolTimeoutMs: number; deadlineAt: number }): Promise<SchoolMetricValue[]> {
        let captured: SchoolMetricValue[] | null = null;
        await this.runner.read(candidate, {
            metricKeys: ["read"] as const,
            read: async (session) => { captured = toMetricValues(await readSchoolMetrics(session)); return { read: 1 }; },
        }, limits);
        if (!captured) throw new Error("reader produced no values");
        return captured;
    }
}
