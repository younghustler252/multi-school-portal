import { Prisma } from "../../../generated/public";
import {
    SCHOOL_STATUSES, VERIFICATION_STATUSES,
    type InstantRange, type PlatformMetricsRepository, type RegistrationCounts, type SchoolSnapshotCounts, type UserSnapshotCounts,
} from "./platform-metrics.repository";

/** The one capability used: parameterised raw reads on the PUBLIC client (the real PrismaClient satisfies it structurally). */
export interface PublicRawReader { $queryRaw<T = unknown>(query: Prisma.Sql): Promise<T> }
interface Dependencies { prismaClient: PublicRawReader }

/*
| Every statement is a single SELECT (one statement = one consistent snapshot) over the public tables only, with values bound as
| parameters. The createdAt columns are UTC `timestamp(3)` WITHOUT zone; the bucket instants are converted with
| `AT TIME ZONE 'UTC'` so the comparison never depends on the database session zone. Counts are cast to int in SQL.
| Query-plan note: School and User are read by sequential scan for snapshots and by a createdAt range scan per bucket; no index is
| added or assumed here (see the PR for the plan observations and their limits).
*/
const asDate = (ms: number) => new Date(ms).toISOString();

/** `(idx, lo, hi)` rows for a VALUES list. `lo`/`hi` become UTC timestamps (without zone) at the point of use. */
const rangeValues = (ranges: readonly InstantRange[]) =>
    Prisma.join(ranges.map((r, i) => Prisma.sql`(${i}::int, ${asDate(r.startMs)}::timestamptz, ${asDate(r.endMs)}::timestamptz)`));

export class PlatformMetricsRepositoryImpl implements PlatformMetricsRepository {
    constructor(private readonly d: Dependencies) {}

    async schoolSnapshot(): Promise<SchoolSnapshotCounts> {
        const [r] = await this.d.prismaClient.$queryRaw<Array<Record<string, number>>>(Prisma.sql`
            SELECT count(*)::int AS total,
                   count(*) FILTER (WHERE status = 'pending')::int      AS s_pending,
                   count(*) FILTER (WHERE status = 'active')::int       AS s_active,
                   count(*) FILTER (WHERE status = 'suspended')::int    AS s_suspended,
                   count(*) FILTER (WHERE status = 'deactivated')::int  AS s_deactivated,
                   count(*) FILTER (WHERE "schemaProvisionedAt" IS NULL)::int AS not_provisioned,
                   count(*) FILTER (WHERE "verificationStatus" = 'unverified')::int   AS v_unverified,
                   count(*) FILTER (WHERE "verificationStatus" = 'under_review')::int AS v_under_review,
                   count(*) FILTER (WHERE "verificationStatus" = 'verified')::int     AS v_verified,
                   count(*) FILTER (WHERE "verificationStatus" = 'rejected')::int     AS v_rejected
            FROM "School" WHERE "deletedAt" IS NULL`);
        const n = (k: string) => Number(r?.[k] ?? 0);
        return {
            total: n("total"),
            byStatus: Object.fromEntries(SCHOOL_STATUSES.map(s => [s, n(`s_${s}`)])) as SchoolSnapshotCounts["byStatus"],
            notProvisioned: n("not_provisioned"),
            byVerification: Object.fromEntries(VERIFICATION_STATUSES.map(v => [v, n(`v_${v}`)])) as SchoolSnapshotCounts["byVerification"],
        };
    }

    async schoolRegistrations(ranges: readonly InstantRange[]): Promise<RegistrationCounts[]> {
        if (ranges.length === 0) return [];
        const rows = await this.d.prismaClient.$queryRaw<Array<{ idx: number; created: number; still: number }>>(Prisma.sql`
            SELECT b.idx, count(sc.id)::int AS created, count(sc.id) FILTER (WHERE sc."deletedAt" IS NULL)::int AS still
            FROM (VALUES ${rangeValues(ranges)}) AS b(idx, lo, hi)
            LEFT JOIN "School" sc ON sc."createdAt" >= (b.lo AT TIME ZONE 'UTC') AND sc."createdAt" < (b.hi AT TIME ZONE 'UTC')
            GROUP BY b.idx ORDER BY b.idx`);
        const byIdx = new Map(rows.map(r => [Number(r.idx), r]));
        return ranges.map((_, i) => ({ created: Number(byIdx.get(i)?.created ?? 0), stillPresent: Number(byIdx.get(i)?.still ?? 0) }));
    }

    async userSnapshot(): Promise<UserSnapshotCounts> {
        const [r] = await this.d.prismaClient.$queryRaw<Array<Record<string, number>>>(Prisma.sql`
            SELECT (SELECT count(*)::int FROM "User")                                      AS total,
                   (SELECT count(*)::int FROM "User" WHERE "isEmailVerified")              AS email_verified,
                   (SELECT count(*)::int FROM "User" WHERE "isActive")                     AS active,
                   (SELECT count(*)::int FROM "PlatformMember" WHERE status = 'active')    AS platform_members,
                   (SELECT count(DISTINCT us."userId")::int FROM "UserSchool" us
                      JOIN "School" sc ON sc.id = us."schoolId" WHERE sc."deletedAt" IS NULL) AS linked`);
        const n = (k: string) => Number(r?.[k] ?? 0);
        const total = n("total");
        return {
            total, emailVerified: n("email_verified"), emailUnverified: total - n("email_verified"),
            active: n("active"), inactive: total - n("active"), platformMembers: n("platform_members"), linkedToSchool: n("linked"),
        };
    }

    async newIdentities(ranges: readonly InstantRange[]): Promise<number[]> {
        if (ranges.length === 0) return [];
        const rows = await this.d.prismaClient.$queryRaw<Array<{ idx: number; n: number }>>(Prisma.sql`
            SELECT b.idx, count(u.id)::int AS n
            FROM (VALUES ${rangeValues(ranges)}) AS b(idx, lo, hi)
            LEFT JOIN "User" u ON u."createdAt" >= (b.lo AT TIME ZONE 'UTC') AND u."createdAt" < (b.hi AT TIME ZONE 'UTC')
            GROUP BY b.idx ORDER BY b.idx`);
        const byIdx = new Map(rows.map(r => [Number(r.idx), Number(r.n)]));
        return ranges.map((_, i) => byIdx.get(i) ?? 0);
    }
}
