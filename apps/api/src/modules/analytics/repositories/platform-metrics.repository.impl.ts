import { Prisma } from "../../../generated/public";
import {
    SCHOOL_STATUSES, VERIFICATION_STATUSES, LIVE_SUBSCRIPTION_STATUSES, ATTEMPT_METHODS, UNATTRIBUTED_REASONS, EXCEPTION_KINDS, EXCEPTION_RESOLUTIONS,
    type InstantRange, type PlatformMetricsRepository, type RegistrationCounts, type SchoolSnapshotCounts, type UserSnapshotCounts,
    type SubscriptionDistributionCounts, type CashCollectedCounts, type BilledCounts, type ExceptionCounts, type MoneyCount,
    type AttemptMethodKey, type UnattributedReasonKey, type ExceptionKindKey, type ExceptionResolutionKey, type LiveSubscriptionStatus,
} from "./platform-metrics.repository";
import { sumMoney } from "../domain/kobo-sum";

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

    // ================= S4: subscription and revenue (same rules: one SELECT per figure group, bound parameters, public tables only) =================

    /*
    | P-6. ONE statement, so the plan and the status breakdowns come from the same snapshot. `latest` keeps one row per school: the latest live
    | subscription (createdAt DESC, id DESC as a deterministic tie-break), as findActiveBySchoolId does, for schools with deletedAt IS NULL.
    | Counting rows instead would double-count a school with two live rows (the schema has no uniqueness rule for it).
    */
    async subscriptionDistribution(): Promise<SubscriptionDistributionCounts> {
        const rows = await this.d.prismaClient.$queryRaw<Array<{ dim: string; k: string; n: number }>>(Prisma.sql`
            WITH latest AS (
                SELECT DISTINCT ON (s."schoolId") s."schoolId" AS school_id, s."planId" AS plan_id, s.status::text AS status
                FROM "Subscription" s JOIN "School" sc ON sc.id = s."schoolId"
                WHERE s.status IN ('trialing', 'active', 'past_due') AND sc."deletedAt" IS NULL
                ORDER BY s."schoolId", s."createdAt" DESC, s.id DESC
            )
            SELECT 'plan' AS dim, CASE WHEN p."isCustom" THEN 'custom' ELSE p.name END AS k, count(*)::int AS n
              FROM latest l JOIN "Plan" p ON p.id = l.plan_id GROUP BY 1, 2
            UNION ALL
            SELECT 'plan', p.name, 0 FROM "Plan" p WHERE p."isActive" AND NOT p."isCustom"
            UNION ALL
            SELECT 'status', status, count(*)::int FROM latest GROUP BY status`);
        const plans = new Map<string, number>();
        const byStatus = Object.fromEntries(LIVE_SUBSCRIPTION_STATUSES.map(k => [k, 0])) as Record<LiveSubscriptionStatus, number>;
        for (const r of rows) {
            if (r.dim === "plan") plans.set(r.k, (plans.get(r.k) ?? 0) + Number(r.n));
            else if ((LIVE_SUBSCRIPTION_STATUSES as readonly string[]).includes(r.k)) byStatus[r.k as LiveSubscriptionStatus] = Number(r.n);
        }
        const byPlan = [...plans.entries()].map(([plan, schools]) => ({ plan, schools })).sort((a, b) => a.plan.localeCompare(b.plan));
        return { total: LIVE_SUBSCRIPTION_STATUSES.reduce((a, k) => a + byStatus[k], 0), byPlan, byStatus };
    }

    /*
    | P-9. The amount is ALWAYS the invoice's own amountPaidKobo, taken once per invoice from `paid` (status paid, totalKobo > 0, paidAt in
    | the bucket). `cls` then reduces each invoice's attempts to (count, method, amount) with GROUP BY the invoice, so an invoice is one row
    | however many attempts it has: the attempt join can never multiply cash. An attempt qualifies only if it is `success` and has NO
    | CapturedPaymentException row. Exactly one qualifying attempt with the same amount goes to its method; none, several, or one with a
    | different amount goes to `unattributed:<reason>`. No attempt is ever chosen among several. Exception amounts are never read here.
    | min(...) over a group of exactly one row is just that row's value; it is only used when n = 1.
    */
    async cashCollected(ranges: readonly InstantRange[]): Promise<CashCollectedCounts[]> {
        if (ranges.length === 0) return [];
        const rows = await this.d.prismaClient.$queryRaw<Array<{ idx: number; cat: string; amt: string; n: number }>>(Prisma.sql`
            WITH b(idx, lo, hi) AS (VALUES ${rangeValues(ranges)}),
            paid AS (
                SELECT b.idx, i.id, i."amountPaidKobo" AS amt
                FROM b JOIN "SubscriptionInvoice" i
                  ON i.status = 'paid' AND i."totalKobo" > 0
                 AND i."paidAt" >= (b.lo AT TIME ZONE 'UTC') AND i."paidAt" < (b.hi AT TIME ZONE 'UTC')
            ),
            cls AS (
                SELECT p.idx, p.id, p.amt, count(a.id) AS n, min(a.method::text) AS method, min(a."amountKobo") AS aamt
                FROM paid p
                LEFT JOIN "PaymentAttempt" a
                  ON a."invoiceId" = p.id AND a.status = 'success'
                 AND NOT EXISTS (SELECT 1 FROM "CapturedPaymentException" x WHERE x."attemptId" = a.id)
                GROUP BY p.idx, p.id, p.amt
            )
            SELECT idx,
                   CASE WHEN n = 1 AND aamt = amt THEN method
                        WHEN n = 1 THEN 'unattributed:attempt_amount_differs'
                        WHEN n = 0 THEN 'unattributed:no_qualifying_attempt'
                        ELSE 'unattributed:multiple_qualifying_attempts' END AS cat,
                   sum(amt)::text AS amt, count(*)::int AS n
            FROM cls GROUP BY 1, 2`);
        return ranges.map((_, i) => {
            const mine = rows.filter(r => Number(r.idx) === i);
            const pick = (cat: string): MoneyCount => { const r = mine.find(x => x.cat === cat); return { amountKobo: r ? String(r.amt) : "0", count: r ? Number(r.n) : 0 }; };
            const byMethod = Object.fromEntries(ATTEMPT_METHODS.map(m => [m, pick(m)])) as Record<AttemptMethodKey, MoneyCount>;
            const unattributed = Object.fromEntries(UNATTRIBUTED_REASONS.map(r => [r, pick(`unattributed:${r}`)])) as Record<UnattributedReasonKey, MoneyCount>;
            return { total: sumMoney([...Object.values(byMethod), ...Object.values(unattributed)]), byMethod, unattributed };
        });
    }

    /* P-10: invoice value by issuedAt (a different clock from paidAt). Positive-value invoices only. `uncollectible` is a subset of `billed`. */
    async billed(ranges: readonly InstantRange[]): Promise<BilledCounts[]> {
        if (ranges.length === 0) return [];
        const rows = await this.d.prismaClient.$queryRaw<Array<Record<string, string | number>>>(Prisma.sql`
            SELECT b.idx,
                   coalesce(sum(i."totalKobo") FILTER (WHERE i.status IN ('paid', 'open', 'uncollectible')), 0)::text AS billed_amt,
                   (count(i.id) FILTER (WHERE i.status IN ('paid', 'open', 'uncollectible')))::int                    AS billed_n,
                   coalesce(sum(i."totalKobo") FILTER (WHERE i.status = 'void'), 0)::text                             AS void_amt,
                   (count(i.id) FILTER (WHERE i.status = 'void'))::int                                                AS void_n,
                   coalesce(sum(i."totalKobo") FILTER (WHERE i.status = 'uncollectible'), 0)::text                    AS unc_amt,
                   (count(i.id) FILTER (WHERE i.status = 'uncollectible'))::int                                       AS unc_n
            FROM (VALUES ${rangeValues(ranges)}) AS b(idx, lo, hi)
            LEFT JOIN "SubscriptionInvoice" i
              ON i."totalKobo" > 0 AND i."issuedAt" >= (b.lo AT TIME ZONE 'UTC') AND i."issuedAt" < (b.hi AT TIME ZONE 'UTC')
            GROUP BY b.idx ORDER BY b.idx`);
        const byIdx = new Map(rows.map(r => [Number(r.idx), r]));
        const m = (r: Record<string, string | number> | undefined, a: string, n: string): MoneyCount => ({ amountKobo: r ? String(r[a]) : "0", count: r ? Number(r[n]) : 0 });
        return ranges.map((_, i) => { const r = byIdx.get(i); return { billed: m(r, "billed_amt", "billed_n"), voided: m(r, "void_amt", "void_n"), uncollectible: m(r, "unc_amt", "unc_n") }; });
    }

    /* P-11: one statement, three groupings. `resolved` is grouped by the terminal STATUS (refunded / applied_manually / dismissed), which is what the resolve action records; the free-text note is never read. */
    async exceptions(range: InstantRange): Promise<ExceptionCounts> {
        const lo = asDate(range.startMs), hi = asDate(range.endMs);
        const rows = await this.d.prismaClient.$queryRaw<Array<{ bucket: string; k: string; amt: string; n: number }>>(Prisma.sql`
            SELECT 'open' AS bucket, kind::text AS k, coalesce(sum("amountKobo"), 0)::text AS amt, count(*)::int AS n
              FROM "CapturedPaymentException" WHERE status = 'open' GROUP BY kind
            UNION ALL
            SELECT 'created', kind::text, coalesce(sum("amountKobo"), 0)::text, count(*)::int
              FROM "CapturedPaymentException"
             WHERE "createdAt" >= (${lo}::timestamptz AT TIME ZONE 'UTC') AND "createdAt" < (${hi}::timestamptz AT TIME ZONE 'UTC') GROUP BY kind
            UNION ALL
            SELECT 'resolved', status::text, coalesce(sum("amountKobo"), 0)::text, count(*)::int
              FROM "CapturedPaymentException"
             WHERE status <> 'open' AND "resolvedAt" IS NOT NULL
               AND "resolvedAt" >= (${lo}::timestamptz AT TIME ZONE 'UTC') AND "resolvedAt" < (${hi}::timestamptz AT TIME ZONE 'UTC') GROUP BY status`);
        const pick = (bucket: string, k: string): MoneyCount => { const r = rows.find(x => x.bucket === bucket && x.k === k); return { amountKobo: r ? String(r.amt) : "0", count: r ? Number(r.n) : 0 }; };
        const kinds = (b: string) => Object.fromEntries(EXCEPTION_KINDS.map(k => [k, pick(b, k)])) as Record<ExceptionKindKey, MoneyCount>;
        return {
            open: kinds("open"), created: kinds("created"),
            resolved: Object.fromEntries(EXCEPTION_RESOLUTIONS.map(k => [k, pick("resolved", k)])) as Record<ExceptionResolutionKey, MoneyCount>,
        };
    }
}
