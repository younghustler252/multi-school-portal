import { randomUUID } from "node:crypto";
import type { PrismaClient, Prisma } from "../../../generated/public/client";
import { readModelStore } from "../read-model/read-model.persistence";
import { METRIC_KEYS } from "../school-metrics/school-metric.definitions";
import { METRIC_SLOTS } from "./refresh.slots";
import type { LeaseResult, RefreshStore, RunCounts } from "./refresh.ports";
import type { RefreshOutcome, RefreshTrigger, StoredFailureReason } from "../read-model/read-model.constants";
import type { SchoolMetricValue } from "../school-metrics/school-metric.readings";

/*
| Prisma implementation of the refresh store over the S6.1 read model (the A2 boundary allows this directory to use it).
|
| LEASE: the open AnalyticsRefreshRun row (finishedAt IS NULL) is the lease, so it lives in the public database, survives a Redis reset
| and needs no schema change. Acquisition runs in one short transaction under pg_advisory_xact_lock (transaction-scoped: released at
| COMMIT, never held across a pooled connection, so it is NOT a held connection for the length of a sweep). Under that lock: close runs
| older than the TTL as `aborted`, refuse if another open run remains, else insert the run. Closing a run is `WHERE finishedAt IS NULL`,
| so a sweep that lost its lease cannot overwrite the run that replaced it.
|
| WRITES: a successful read replaces a school's rows only when its asOf is NEWER (INSERT .. ON CONFLICT .. DO UPDATE .. WHERE asOf < EXCLUDED.asOf,
| on both partial unique indexes, as proven in the S6.1 DB test), so a late or replayed write cannot move a value backwards. A failed read
| only touches status / reason / lastAttemptAt: the last good value and its asOf are retained.
*/
const LEASE_LOCK_KEY = 7206030001;   // arbitrary constant, unique to this lock
const TX = { maxWait: 5_000, timeout: 15_000 } as const;
type Tx = Prisma.TransactionClient;

export class PrismaReadModelStore implements RefreshStore {
    private readonly rm: ReturnType<typeof readModelStore>;
    constructor(private readonly client: PrismaClient) { this.rm = readModelStore(client); }

    async acquireLease(input: { definitionVersion: number; trigger: RefreshTrigger; now: Date; leaseTtlMs: number }): Promise<LeaseResult> {
        return this.client.$transaction(async (tx) => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(7206030001)`;
            const cutoff = new Date(input.now.getTime() - input.leaseTtlMs);
            const expired = await tx.analyticsRefreshRun.updateMany({ where: { finishedAt: null, startedAt: { lt: cutoff } }, data: { finishedAt: input.now, outcome: "aborted" } });
            if (await tx.analyticsRefreshRun.count({ where: { finishedAt: null } }) > 0) return { status: "held" } as const;
            const run = await tx.analyticsRefreshRun.create({ data: { definitionVersion: input.definitionVersion, trigger: input.trigger, startedAt: input.now }, select: { id: true } });
            return { status: "acquired", runId: run.id, expiredLeasesRecovered: expired.count } as const;
        }, TX);
    }

    async removeRowsOutsideProvisioned(keepSchoolIds: readonly string[]): Promise<number> {
        const r = await this.rm.metrics.deleteMany({ where: keepSchoolIds.length ? { schoolId: { notIn: [...keepSchoolIds] } } : {} });
        return r.count;
    }

    async oldestAttempts(schoolIds: readonly string[]): Promise<ReadonlyMap<string, number>> {
        if (schoolIds.length === 0) return new Map();
        const rows = await this.rm.metrics.groupBy({ by: ["schoolId"], where: { schoolId: { in: [...schoolIds] } }, _min: { lastAttemptAt: true } });
        const out = new Map<string, number>();
        for (const r of rows) out.set(r.schoolId, r._min.lastAttemptAt ? r._min.lastAttemptAt.getTime() : 0);
        return out;
    }

    async saveRead(input: { runId: string; schoolId: string; asOf: Date; values: readonly SchoolMetricValue[] }): Promise<void> {
        await this.client.$transaction(async (tx) => {
            for (const v of input.values) await this.upsertValue(tx, input, v);
        }, TX);
    }

    private upsertValue(tx: Tx, i: { runId: string; schoolId: string; asOf: Date }, v: SchoolMetricValue) {
        const id = randomUUID();
        return v.persona === null
            ? tx.$executeRaw`INSERT INTO "AnalyticsSchoolMetric" ("id","schoolId","metricKey","persona","definitionVersion","value","asOf","status","lastFailureReason","lastAttemptAt","refreshRunId","updatedAt")
                VALUES (${id}, ${i.schoolId}, ${v.metricKey}, NULL, ${v.definitionVersion}, ${v.value}, ${i.asOf}, 'ok', NULL, ${i.asOf}, ${i.runId}, now())
                ON CONFLICT ("schoolId","metricKey","definitionVersion") WHERE "persona" IS NULL
                DO UPDATE SET "value"=EXCLUDED."value","asOf"=EXCLUDED."asOf","status"='ok',"lastFailureReason"=NULL,"lastAttemptAt"=EXCLUDED."lastAttemptAt","refreshRunId"=EXCLUDED."refreshRunId","updatedAt"=now()
                WHERE "AnalyticsSchoolMetric"."asOf" IS NULL OR "AnalyticsSchoolMetric"."asOf" < EXCLUDED."asOf"`
            : tx.$executeRaw`INSERT INTO "AnalyticsSchoolMetric" ("id","schoolId","metricKey","persona","definitionVersion","value","asOf","status","lastFailureReason","lastAttemptAt","refreshRunId","updatedAt")
                VALUES (${id}, ${i.schoolId}, ${v.metricKey}, ${v.persona}::"Persona", ${v.definitionVersion}, ${v.value}, ${i.asOf}, 'ok', NULL, ${i.asOf}, ${i.runId}, now())
                ON CONFLICT ("schoolId","metricKey","definitionVersion","persona") WHERE "persona" IS NOT NULL
                DO UPDATE SET "value"=EXCLUDED."value","asOf"=EXCLUDED."asOf","status"='ok',"lastFailureReason"=NULL,"lastAttemptAt"=EXCLUDED."lastAttemptAt","refreshRunId"=EXCLUDED."refreshRunId","updatedAt"=now()
                WHERE "AnalyticsSchoolMetric"."asOf" IS NULL OR "AnalyticsSchoolMetric"."asOf" < EXCLUDED."asOf"`;
    }

    async saveFailure(input: { runId: string; schoolId: string; reason: StoredFailureReason; at: Date; definitionVersion: number }): Promise<void> {
        await this.client.$transaction(async (tx) => {
            for (const slot of METRIC_SLOTS.filter(s => s.definitionVersion === input.definitionVersion)) {
                const id = randomUUID();
                if (slot.persona === null) await tx.$executeRaw`INSERT INTO "AnalyticsSchoolMetric" ("id","schoolId","metricKey","persona","definitionVersion","value","asOf","status","lastFailureReason","lastAttemptAt","refreshRunId","updatedAt")
                    VALUES (${id}, ${input.schoolId}, ${slot.metricKey}, NULL, ${slot.definitionVersion}, NULL, NULL, 'last_attempt_failed', ${input.reason}::"AnalyticsFailureReason", ${input.at}, ${input.runId}, now())
                    ON CONFLICT ("schoolId","metricKey","definitionVersion") WHERE "persona" IS NULL
                    DO UPDATE SET "status"='last_attempt_failed',"lastFailureReason"=EXCLUDED."lastFailureReason","lastAttemptAt"=EXCLUDED."lastAttemptAt","refreshRunId"=EXCLUDED."refreshRunId","updatedAt"=now()`;
                else await tx.$executeRaw`INSERT INTO "AnalyticsSchoolMetric" ("id","schoolId","metricKey","persona","definitionVersion","value","asOf","status","lastFailureReason","lastAttemptAt","refreshRunId","updatedAt")
                    VALUES (${id}, ${input.schoolId}, ${slot.metricKey}, ${slot.persona}::"Persona", ${slot.definitionVersion}, NULL, NULL, 'last_attempt_failed', ${input.reason}::"AnalyticsFailureReason", ${input.at}, ${input.runId}, now())
                    ON CONFLICT ("schoolId","metricKey","definitionVersion","persona") WHERE "persona" IS NOT NULL
                    DO UPDATE SET "status"='last_attempt_failed',"lastFailureReason"=EXCLUDED."lastFailureReason","lastAttemptAt"=EXCLUDED."lastAttemptAt","refreshRunId"=EXCLUDED."refreshRunId","updatedAt"=now()`;
            }
        }, TX);
    }

    async finishRun(input: { runId: string; finishedAt: Date; outcome: RefreshOutcome; counts: RunCounts }): Promise<boolean> {
        const r = await this.rm.runs.updateMany({ where: { id: input.runId, finishedAt: null }, data: { finishedAt: input.finishedAt, outcome: input.outcome, ...input.counts } });
        return r.count === 1;
    }

    async removeSupersededRows(version: number): Promise<number> {
        const keys = Object.values(METRIC_KEYS) as string[];
        const r = await this.rm.metrics.deleteMany({ where: { OR: [{ definitionVersion: { not: version } }, { metricKey: { notIn: keys } }] } });
        return r.count;
    }

    async purgeRunsOlderThan(cutoff: Date): Promise<number> {
        const r = await this.rm.runs.deleteMany({ where: { startedAt: { lt: cutoff }, finishedAt: { not: null } } });
        return r.count;
    }
}
