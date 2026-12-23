/* R5.2.4 / S4: the subscription and revenue use case with a fake repository, fake audit and fake settings (no database).
   Proves: the envelope and period echo, the basis labels, kobo strings, the response-level reconciliation (R2, R3), that exception
   amounts never enter P-9 or P-10, D11 on the school cells, the explicit unavailable P-7/P-8/P-12, the key-deny and privacy walks,
   the audit shape (no financial value), the overview headline permission rule, and that S4 code has no tenant dependency.
   Run: tsx --import ./tests/setup/env.ts --test tests/analytics/platform-subscriptions.unit.test.ts */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { platformStaff } from "./helpers";
import { PlatformMetricsUseCases, SUBSCRIPTION_BASIS } from "../../src/modules/analytics/usecases/platform-metrics.usecases";
import type {
    BilledCounts, CashCollectedCounts, ExceptionCounts, InstantRange, MoneyCount, PlatformMetricsRepository, SubscriptionDistributionCounts,
} from "../../src/modules/analytics/repositories/platform-metrics.repository";

const NOW = Date.parse("2026-12-19T12:00:00.000Z");
const FULL = platformStaff({ "platform.analytics.view": "ALL", "platform.subscriptions.view": "ALL" });
const ANALYTICS_ONLY = platformStaff({ "platform.analytics.view": "ALL" });
const m = (amountKobo: string, count: number): MoneyCount => ({ amountKobo, count });
const Z = m("0", 0);

/* Distinctive amounts so a leak into the wrong field or into the audit payload is visible. */
const EXC_AMT = "987654321";
const dist = (over: Partial<SubscriptionDistributionCounts> = {}): SubscriptionDistributionCounts => ({
    total: 40, byPlan: [{ plan: "Free", schools: 22 }, { plan: "Pro", schools: 14 }, { plan: "Max", schools: 3 }, { plan: "custom", schools: 1 }],
    byStatus: { trialing: 0, active: 36, past_due: 4 }, ...over,
});
const cashFor = (i: number): CashCollectedCounts => ({
    total: m(String(1_300_000 * (i + 1) + 500_000), 4 * (i + 1) + 1),
    byMethod: { checkout: m(String(1_000_000 * (i + 1)), 2 * (i + 1)), saved_card: m(String(200_000 * (i + 1)), 1 * (i + 1)), manual: m(String(100_000 * (i + 1)), 1 * (i + 1)) },
    unattributed: { no_qualifying_attempt: m("500000", 1), multiple_qualifying_attempts: Z, attempt_amount_differs: Z },
});
const billedFor = (i: number): BilledCounts => ({ billed: m(String(2_000_000 + i), 5), voided: m("300000", 1), uncollectible: m("100000", 1) });
const exc = (): ExceptionCounts => ({
    open: { paid_on_void: m(EXC_AMT, 1), duplicate_payment: Z, amount_mismatch: Z, superseded: Z, coupon_exhausted: Z },
    created: { paid_on_void: Z, duplicate_payment: m("5000", 2), amount_mismatch: Z, superseded: Z, coupon_exhausted: Z },
    resolved: { refunded: m("7000", 1), applied_manually: Z, dismissed: Z },
});

const setup = (opts: { zone?: { effective: string; source: "platform_settings" | "fallback" }; auditFails?: boolean; repoFails?: boolean; dist?: SubscriptionDistributionCounts } = {}) => {
    const calls: string[] = []; const seen: { cash: InstantRange[][]; billed: InstantRange[][]; exc: InstantRange[] } = { cash: [], billed: [], exc: [] };
    const audit: Record<string, unknown>[] = [];
    const repo: PlatformMetricsRepository = {
        async schoolSnapshot() { throw new Error("not used"); }, async schoolRegistrations() { throw new Error("not used"); },
        async userSnapshot() { throw new Error("not used"); }, async newIdentities() { throw new Error("not used"); },
        async subscriptionDistribution() { calls.push("subscriptionDistribution"); if (opts.repoFails) throw Object.assign(new Error("db down"), { code: "P1001" }); return opts.dist ?? dist(); },
        async cashCollected(r) { calls.push("cashCollected"); seen.cash.push([...r]); return r.map((_, i) => cashFor(i)); },
        async billed(r) { calls.push("billed"); seen.billed.push([...r]); return r.map((_, i) => billedFor(i)); },
        async exceptions(r) { calls.push("exceptions"); seen.exc.push(r); return exc(); },
    };
    const uc = new PlatformMetricsUseCases({
        platformAnalyticsSettingsService: { reportingTimeZone: async () => opts.zone ?? { effective: "Africa/Lagos", source: "fallback" } },
        platformMetricsRepository: repo,
        auditService: { log: async p => { if (opts.auditFails) throw new Error("audit down"); audit.push(p); } },
    });
    return { uc, calls, audit, seen };
};
const Q = { from: "2026-10-01", to: "2026-12-01", granularity: "month" as const };      // two Lagos months, in the past relative to NOW
const Q_NOV_DEC = { from: "2026-11-01", to: "2027-01-01", granularity: "month" as const };   // needs a later "now"

describe("S4 /subscriptions: envelope, basis labels, money strings", () => {
    it("echoes the timezone (+source) and the period; the basis block carries the three fixed labels", async () => {
        const { uc } = setup({ zone: { effective: "Europe/London", source: "platform_settings" } });
        const r = await uc.subscriptions(FULL, Q_NOV_DEC, {}, Date.parse("2027-01-05T10:00:00Z"));
        assert.deepEqual(r.period, { from: "2026-11-01", to: "2027-01-01", granularity: "month", weekStart: "monday", timezone: "Europe/London", timezoneSource: "platform_settings", snapshotsIgnorePeriod: true });
        assert.deepEqual(r.platform.basis, { cashCollected: "cash_gross_refunds_not_modelled", billed: "invoice_value", methodSplit: "per_invoice_best_effort_unattributed_reported" });
        assert.deepEqual(SUBSCRIPTION_BASIS, r.platform.basis);
    });

    it("every money value is a decimal STRING of whole kobo (never a JS number), and every count is a number", async () => {
        const r = await setup().uc.subscriptions(FULL, Q, {}, NOW);
        const moneyKeys = /Kobo$/;
        const walk = (v: unknown, path: string) => {
            if (v === null || typeof v !== "object") return;
            if (Array.isArray(v)) { v.forEach((x, i) => walk(x, `${path}[${i}]`)); return; }
            for (const [k, c] of Object.entries(v)) {
                if (moneyKeys.test(k)) { assert.equal(typeof c, "string", `${path}.${k}`); assert.match(c as string, /^\d+$/, `${path}.${k}`); }
                if (/count$/i.test(k)) assert.ok(typeof c === "number" || c === null, `${path}.${k}`);   // null only for a D11-withheld cell
                walk(c, `${path}.${k}`);
            }
        };
        walk(r, "subscriptions");
    });

    it("flows are bucketed in the PLATFORM zone: two Lagos months ask the repository for [31 Oct 23:00Z, 30 Nov 23:00Z) and [30 Nov 23:00Z, 31 Dec 23:00Z) for cash, billed and the exception range", async () => {
        const { uc, seen } = setup();
        const r = await uc.subscriptions(FULL, Q_NOV_DEC, {}, Date.parse("2027-01-05T10:00:00Z"));
        const want = [{ startMs: Date.parse("2026-10-31T23:00:00Z"), endMs: Date.parse("2026-11-30T23:00:00Z") }, { startMs: Date.parse("2026-11-30T23:00:00Z"), endMs: Date.parse("2026-12-31T23:00:00Z") }];
        assert.deepEqual(seen.cash[0], want); assert.deepEqual(seen.billed[0], want);
        assert.deepEqual(seen.exc[0], { startMs: want[0].startMs, endMs: want[1].endMs });
        assert.deepEqual(r.platform.cashCollected.points.map(p => [p.key, p.from, p.to]), [["2026-11", "2026-11-01", "2026-12-01"], ["2026-12", "2026-12-01", "2027-01-01"]]);
    });
});

describe("S4 reconciliation visible in the response (R2, R3) and exception isolation (R4)", () => {
    it("R2: methods + unattributed = cashCollectedKobo, and the invoice counts agree; R3: byReason sums to unattributed", async () => {
        const c = (await setup().uc.subscriptions(FULL, Q, {}, NOW)).platform.cashCollected;
        const big = (s: string) => BigInt(s);
        const methods = Object.values(c.byMethod);
        assert.equal(big(c.cashCollectedKobo), methods.reduce((a, x) => a + big(x.amountKobo), 0n) + big(c.unattributed.amountKobo));
        assert.equal(c.invoiceCount, methods.reduce((a, x) => a + x.invoiceCount, 0) + c.unattributed.invoiceCount);
        const reasons = Object.values(c.unattributed.byReason);
        assert.equal(big(c.unattributed.amountKobo), reasons.reduce((a, x) => a + big(x.amountKobo), 0n));
        assert.equal(c.unattributed.invoiceCount, reasons.reduce((a, x) => a + x.invoiceCount, 0));
        assert.deepEqual(Object.keys(c.byMethod).sort(), ["checkout", "manual", "savedCard"]);
        assert.deepEqual(Object.keys(c.unattributed.byReason).sort(), ["attempt_amount_differs", "multiple_qualifying_attempts", "no_qualifying_attempt"]);
        assert.equal(big(c.cashCollectedKobo), c.points.reduce((a, p) => a + big(p.cashCollectedKobo), 0n), "the period total is the sum of the buckets");
    });

    it("R4: an exception amount appears ONLY under exceptions; it is in neither cash nor billed, anywhere in those sections", async () => {
        const r = await setup().uc.subscriptions(FULL, Q, {}, NOW);
        for (const section of [r.platform.cashCollected, r.platform.billed]) assert.doesNotMatch(JSON.stringify(section), new RegExp(EXC_AMT));
        assert.equal(r.platform.exceptions.open.amountKobo, EXC_AMT);
        assert.equal(r.platform.exceptions.open.count, 1);
        assert.equal(r.platform.exceptions.created.byKind.duplicate_payment.count, 2);
        assert.equal(r.platform.exceptions.resolved.byResolution.refunded.amountKobo, "7000");
        assert.ok(r.platform.exceptions.limitations.includes("captured_not_applied_never_in_cash_or_billed"));
    });

    it("P-10: uncollectible is part of billed and shown separately; voided is separate and NOT part of billed", async () => {
        const b = (await setup().uc.subscriptions(FULL, Q, {}, NOW)).platform.billed;
        assert.equal(b.billedKobo, String(2_000_000 + 0 + 2_000_000 + 1));
        assert.equal(b.voidedKobo, "600000"); assert.equal(b.uncollectibleKobo, "200000");
        assert.ok(b.limitations.includes("uncollectible_is_part_of_billed") && b.limitations.includes("voided_is_not_part_of_billed") && b.limitations.includes("invoice_value_not_revenue"));
    });

    it("the gross-of-refunds limitation is explicit on the cash figure", async () => {
        const c = (await setup().uc.subscriptions(FULL, Q, {}, NOW)).platform.cashCollected;
        for (const code of ["gross_of_unrecorded_provider_refunds", "not_a_provider_settlement_reconciliation", "no_journal_to_reconcile_to", "released_schools_included", "zero_value_invoices_excluded"]) assert.ok(c.limitations.includes(code), code);
    });
});

describe("S4 P-6 distribution: D11 on school cells; P-7, P-8, P-12 explicit", () => {
    it("cells of 1..4 schools are merged into `other` (and withheld while < 5); Free is kept (22); exact total shown", async () => {
        const d = (await setup().uc.subscriptions(FULL, Q, {}, NOW)).platform.distribution;
        assert.equal(d.total, 40);
        assert.deepEqual(d.byPlan, [
            { key: "Free", count: 22, suppressed: false }, { key: "Pro", count: 14, suppressed: false },
            { key: "other", count: null, suppressed: true },   // Max (3) + custom (1) = 4 < 5
        ]);
        assert.deepEqual(d.byStatus, [{ key: "trialing", count: 0, suppressed: false }, { key: "active", count: 36, suppressed: false }, { key: "other", count: null, suppressed: true }]);
        assert.equal(d.basis, "snapshot");
    });

    it("an empty platform: zero cells are kept, the total is 0, and nothing is fabricated", async () => {
        const d = (await setup({ dist: { total: 0, byPlan: [{ plan: "Free", schools: 0 }], byStatus: { trialing: 0, active: 0, past_due: 0 } } }).uc.subscriptions(FULL, Q, {}, NOW)).platform.distribution;
        assert.equal(d.total, 0); assert.deepEqual(d.byPlan, [{ key: "Free", count: 0, suppressed: false }]);
    });

    it("P-7 trials, P-8 lifecycle trends and P-12 recurring revenue are EXPLICIT available:false with the approved reason (never zero)", async () => {
        const p = (await setup().uc.subscriptions(FULL, Q, {}, NOW)).platform;
        assert.deepEqual(p.trials, { available: false, reason: "no_source_data" });
        assert.deepEqual(p.lifecycleTrends, { available: false, reason: "deferred" });
        assert.deepEqual(p.recurringRevenueMetrics, { available: false, reason: "deferred" });
    });

    it("no MRR, ARR, churn or retention key and no trial/lifecycle value exists anywhere in the response (key-deny over every key)", async () => {
        const r = await setup().uc.subscriptions(FULL, Q, {}, NOW);
        const bannedKey = /mrr|(^|[^a-z])arr([^a-z]|$)|churn|retention|nrr|annual|recurring(?!RevenueMetrics$)/i;
        const keys: string[] = [];
        const walk = (v: unknown) => { if (v && typeof v === "object") for (const [k, c] of Object.entries(v)) { keys.push(k); walk(c); } };
        walk(r);
        assert.deepEqual(keys.filter(k => bannedKey.test(k)), []);
        assert.doesNotMatch(JSON.stringify(r).replace(/"recurringRevenueMetrics":\{[^}]*\}/, ""), /mrr|churn|netRevenueRetention/i);
        // the three unavailable keys carry no value at all
        for (const k of ["trials", "lifecycleTrends", "recurringRevenueMetrics"] as const) assert.deepEqual(Object.keys(r.platform[k]).sort(), ["available", "reason"]);
    });
});

describe("S4 privacy: aggregate only", () => {
    it("no invoice, attempt, school, payer or personal field exists as a key; no identifier-looking value either", async () => {
        const r = await setup().uc.subscriptions(FULL, { from: "2026-12-01", to: "2026-12-10", granularity: "day" }, {}, NOW);
        const banned = /^(id|invoiceId|attemptId|paymentAttemptId|schoolId|userId|name|schoolName|payer\w*|email|customerEmail|reference|number|invoiceNumber|rows?|items|list|members|authorizationCode|last4|detail|note|resolution|resolvedById)$/i;
        const walk = (v: unknown, path: string) => {
            if (v === null || typeof v !== "object") return;
            if (Array.isArray(v)) { v.forEach((x, i) => walk(x, `${path}[${i}]`)); return; }
            for (const [k, c] of Object.entries(v)) { assert.equal(banned.test(k), false, `${path}.${k}`); walk(c, `${path}.${k}`); }
        };
        walk(r, "subscriptions");
        assert.doesNotMatch(JSON.stringify(r), /@|[0-9a-f]{8}-[0-9a-f]{4}-|INV-|MANUAL-|school-|user-/i);
    });

    it("no `tenant`, coverage or `complete` field (platform-owned data is complete by construction)", async () => {
        assert.doesNotMatch(JSON.stringify(await setup().uc.subscriptions(FULL, Q, {}, NOW)), /"(tenant|coverage|complete|observed|partial|candidateSchools|readSchools|unreadable\w*)"/);
    });
});

describe("S4 audit (D8): one request-level event, no financial value, no personal data", () => {
    it("exactly one platform.analytics.read event, route=subscriptions, written after the reads, with route/period/outcome only", async () => {
        const { uc, audit, calls } = setup();
        await uc.subscriptions(FULL, { from: "2026-12-01", to: "2026-12-10", granularity: "week" }, { ipAddress: "10.0.0.1", userAgent: "ua" }, NOW);
        assert.equal(audit.length, 1);
        const e = audit[0] as any;
        assert.equal(e.action, "platform.analytics.read"); assert.equal(e.entity, "PlatformAnalytics"); assert.equal(e.module, "analytics");
        assert.equal(e.userId, "user-p"); assert.equal(e.schoolId, null); assert.equal(e.entityId, null);
        assert.deepEqual(e.newValue, { route: "subscriptions", period: { from: "2026-12-01", to: "2026-12-10", granularity: "week", weekStart: "monday", timezone: "Africa/Lagos" }, snapshotsIgnorePeriod: true, outcome: "success" });
        assert.deepEqual(Object.keys(e).sort(), ["action", "entity", "entityId", "ipAddress", "module", "newValue", "schoolId", "userAgent", "userId"]);
        const json = JSON.stringify(e);
        for (const needle of [EXC_AMT, "1300000", "1800000", "500000", "2000000", "kobo", "Kobo", "Free", "Pro", "invoice", "payer", "@"]) assert.equal(json.includes(needle), false, `audit payload leaks ${needle}`);
        assert.deepEqual(calls.slice(0, 4), ["subscriptionDistribution", "cashCollected", "billed", "exceptions"]);
    });

    it("a failed read is audited once as outcome=error with the code only; the audit never fails the response", async () => {
        const a = setup({ repoFails: true });
        await assert.rejects(a.uc.subscriptions(FULL, Q, {}, NOW), /db down/);
        assert.equal(a.audit.length, 1); assert.equal((a.audit[0] as any).newValue.outcome, "error"); assert.equal((a.audit[0] as any).newValue.errorCode, "P1001");
        assert.doesNotMatch(JSON.stringify(a.audit[0]), /db down/);
        const ok = await setup().uc.subscriptions(FULL, Q, {}, NOW);
        const broken = await setup({ auditFails: true }).uc.subscriptions(FULL, Q, {}, NOW);
        assert.deepEqual(broken, ok);
    });

    it("an invalid query (400) starts no read and writes no audit event", async () => {
        const { uc, calls, audit } = setup();
        await assert.rejects(uc.subscriptions(FULL, { from: "2026-12-10", to: "2026-12-01" }, {}, NOW));
        assert.deepEqual(calls, []); assert.equal(audit.length, 0);
    });
});

describe("S4 overview headline (P-6 counts only; no money)", () => {
    const overviewSetup = () => {
        const { uc, calls } = setup();
        (uc as any).d.platformMetricsRepository.schoolSnapshot = async () => ({ total: 70, byStatus: { pending: 3, active: 60, suspended: 7, deactivated: 0 }, notProvisioned: 2, byVerification: { unverified: 4, under_review: 6, verified: 55, rejected: 5 } });
        (uc as any).d.platformMetricsRepository.userSnapshot = async () => ({ total: 500, emailVerified: 450, emailUnverified: 50, active: 490, inactive: 10, platformMembers: 3, linkedToSchool: 480 });
        return { uc, calls };
    };
    it("with both permissions: a snapshot headline of counts (total and status cells, D11 applied); no money, no plan names", async () => {
        const { uc } = overviewSetup();
        const r = await uc.overview(FULL, {}, {}, NOW);
        assert.deepEqual(r.platform.subscriptions, { available: true, basis: "snapshot", total: 40, byStatus: [{ key: "trialing", count: 0, suppressed: false }, { key: "active", count: 36, suppressed: false }, { key: "other", count: null, suppressed: true }] });
        assert.doesNotMatch(JSON.stringify(r), /kobo|revenue|mrr|arr\b|churn|cash|billed|Free|Pro\b/i);
    });
    it("without platform.subscriptions.view: an explicit permission_missing, and the subscription data is never read", async () => {
        const { uc, calls } = overviewSetup();
        const r = await uc.overview(ANALYTICS_ONLY, {}, {}, NOW);
        assert.deepEqual(r.platform.subscriptions, { available: false, reason: "permission_missing" });
        assert.equal(calls.includes("subscriptionDistribution"), false);
    });
});

describe("S4 has no tenant dependency (static)", () => {
    const root = join(__dirname, "../../src/modules/analytics");
    it("the S4 use case, repository and domain files import no TenantAggregator, tenant client or context, and call no tenant API", () => {
        for (const f of ["usecases/platform-metrics.usecases.ts", "repositories/platform-metrics.repository.ts", "repositories/platform-metrics.repository.impl.ts", "domain/kobo-sum.ts"]) {
            const src = readFileSync(join(root, f), "utf8");
            const imports = [...src.matchAll(/(?:from|require\()\s*["']([^"']+)["']/g)].map(x => x[1]);
            for (const i of imports) assert.doesNotMatch(i, /tenant-aggregation|tenant\.context|generated\/tenant|tenant-pool|prisma\.client/i, `${f} imports ${i}`);
            assert.doesNotMatch(src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, ""), /withTenantTransaction|getTenantClient|TenantContext|TenantAggregator|createTenantAggregator/, f);
        }
    });
    it("S4 does not reuse the legacy /platform/subscriptions/stats code (list-price MRR/ARR, released schools included; D13)", () => {
        for (const f of ["usecases/platform-metrics.usecases.ts", "repositories/platform-metrics.repository.impl.ts"]) {
            const src = readFileSync(join(root, f), "utf8");
            assert.doesNotMatch(src, /modules\/subscriptions|GetBillingStatsUseCase|getPlanDistribution|getBillingStats|monthlyEquivalent/);
        }
    });
});
