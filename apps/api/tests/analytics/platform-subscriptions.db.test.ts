/* R5.2.4 / S4: P-6, P-9, P-10 and P-11 on the REAL public database (disposable TEST_DATABASE_URL), each compared with an INDEPENDENT SQL query
   (different SQL text, correlated subqueries instead of joins, run through a separate pg connection, not Prisma).
   - Shared database: global snapshots (P-6, open exceptions) are checked as DELTAS or by before/after parity with retry.
   - Flow fixtures use paidAt / issuedAt / createdAt in the year 2001, a window nothing else writes to, so those figures are exact.
   - Fixtures F1..F10 follow the roadmap section 6.1. They are written as the billing engine writes them (BillingEngine.applyInvoice sets
     status paid, amountPaidKobo = totalKobo, paidAt; attempts and exceptions are separate rows); F5..F7 are synthetic by definition.
   - Nothing here asserts that cash equals attempt amounts or a provider settlement total.
   Runs only when TEST_DATABASE_URL is set. Every row carries the tag and is deleted in after(). */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { dbTestsEnabled, skipReason, testDatabaseUrl } from "../helpers/test-database";
import { resolvePlatformPeriod } from "../../src/modules/analytics/domain/platform-period";
import type { PlatformMetricsRepository, InstantRange } from "../../src/modules/analytics/repositories/platform-metrics.repository";

const tag = randomBytes(4).toString("hex");
const sub = (n: string) => `ps-${tag}-${n}`;
const LAGOS = "Africa/Lagos";
const NOW = Date.parse("2026-12-20T10:00:00Z");
const day = (d: string): InstantRange => ({ startMs: Date.parse(`${d}T00:00:00Z`), endMs: Date.parse(`${d}T00:00:00Z`) + 86_400_000 });
const wide: InstantRange = { startMs: Date.parse("2001-01-01T00:00:00Z"), endMs: Date.parse("2002-01-01T00:00:00Z") };

describe("subscription and revenue metrics P-6, P-9, P-10, P-11 against independent SQL", { skip: dbTestsEnabled ? false : skipReason }, () => {
    let repo: PlatformMetricsRepository;
    let prisma: typeof import("../../src/infrastructure/database/prisma/prisma.client")["prisma"];
    let sql: Pool;
    const q = async <T = any>(text: string, params: unknown[] = []): Promise<T[]> => (await sql.query(text, params)).rows;
    let planFree = "", planPro = "";

    before(async () => {
        ({ prisma } = await import("../../src/infrastructure/database/prisma/prisma.client"));
        const { PlatformMetricsRepositoryImpl } = await import("../../src/modules/analytics/repositories/platform-metrics.repository.impl");
        repo = new PlatformMetricsRepositoryImpl({ prismaClient: prisma as never });
        sql = new Pool({ connectionString: testDatabaseUrl, max: 2 });
        planFree = (await prisma.plan.create({ data: { name: `ps-${tag}-free`, monthlyPriceKobo: 0, yearlyPriceKobo: 0 } as never, select: { id: true } })).id;
        planPro  = (await prisma.plan.create({ data: { name: `ps-${tag}-pro`, monthlyPriceKobo: 100, yearlyPriceKobo: 1000 } as never, select: { id: true } })).id;
    });
    after(async () => {
        const where = { school: { subdomain: { startsWith: `ps-${tag}` } } };
        await sql.query(`DELETE FROM "CapturedPaymentException" WHERE "schoolId" IN (SELECT id FROM "School" WHERE subdomain LIKE $1)`, [`ps-${tag}%`]);
        await prisma.paymentAttempt.deleteMany({ where: { invoice: where } as never });
        await prisma.subscriptionInvoice.deleteMany({ where: where as never });
        await prisma.subscription.deleteMany({ where: where as never });
        await prisma.paymentMethod.deleteMany({ where: where as never });
        await prisma.school.deleteMany({ where: { subdomain: { startsWith: `ps-${tag}` } } });
        await prisma.plan.deleteMany({ where: { id: { in: [planFree, planPro] } } });
        await sql.end();
    });

    /* ---------------- builders ---------------- */
    const mkSchool = async (n: string, deletedAt: Date | null = null) =>
        (await prisma.school.create({ data: { name: `PS ${tag} ${n}`, subdomain: sub(n), email: `${sub(n)}@example.test`, status: deletedAt ? "deactivated" : "active", isActive: !deletedAt, deletedAt } as never, select: { id: true } })).id;
    const mkSub = async (schoolId: string, planId: string, status: string, createdAt: Date) =>
        (await prisma.subscription.create({ data: { schoolId, planId, status, currentPeriodStart: createdAt, currentPeriodEnd: new Date(createdAt.getTime() + 30 * 86_400_000), createdAt } as never, select: { id: true } })).id;
    let seq = 0;
    const mkInvoice = async (s: { schoolId: string; subscriptionId: string }, o: { status: "open" | "paid" | "void" | "uncollectible"; total: number; issuedAt: Date; paidAt?: Date | null; paid?: number; periodEnd?: Date }) =>
        (await prisma.subscriptionInvoice.create({
            data: { number: `PS-${tag}-${++seq}`, subscriptionId: s.subscriptionId, schoolId: s.schoolId, planId: planPro, billingCycle: "monthly", reason: "renewal", status: o.status,
                    periodStart: o.issuedAt, periodEnd: o.periodEnd ?? new Date(o.issuedAt.getTime() + 86_400_000), subtotalKobo: o.total, totalKobo: o.total,
                    amountPaidKobo: o.status === "paid" ? (o.paid ?? o.total) : 0, dueDate: o.issuedAt, issuedAt: o.issuedAt, paidAt: o.status === "paid" ? (o.paidAt ?? o.issuedAt) : null } as never,
            select: { id: true },
        })).id;
    const mkAttempt = async (invoiceId: string, o: { status?: "success" | "failed" | "pending"; method: "checkout" | "saved_card" | "manual"; amount: number }) =>
        (await prisma.paymentAttempt.create({ data: { invoiceId, reference: `ps-${tag}-${randomUUID()}`, amountKobo: o.amount, status: o.status ?? "success", method: o.method } as never, select: { id: true } })).id;
    const mkException = async (attemptId: string, invoiceId: string, schoolId: string, o: { kind: string; amount: number; status?: string; createdAt?: Date; resolvedAt?: Date | null }) =>
        (await prisma.capturedPaymentException.create({ data: { attemptId, invoiceId, schoolId, kind: o.kind, reference: `ps-${tag}-x-${randomUUID()}`, amountKobo: o.amount, status: o.status ?? "open", createdAt: o.createdAt ?? new Date("2001-01-01T00:00:00Z"), resolvedAt: o.resolvedAt ?? null } as never, select: { id: true } })).id;

    /** Independent P-9 per range: a scalar-subquery formulation instead of the repository's join + group. */
    const sqlCash = async (r: InstantRange) => {
        const rows = await q(
            `SELECT i.id, i."amountPaidKobo" AS amt,
                    (SELECT count(*) FROM "PaymentAttempt" a WHERE a."invoiceId" = i.id AND a.status = 'success' AND a.id NOT IN (SELECT "attemptId" FROM "CapturedPaymentException")) AS n,
                    (SELECT a.method::text FROM "PaymentAttempt" a WHERE a."invoiceId" = i.id AND a.status = 'success' AND a.id NOT IN (SELECT "attemptId" FROM "CapturedPaymentException") ORDER BY a.id LIMIT 1) AS method,
                    (SELECT a."amountKobo" FROM "PaymentAttempt" a WHERE a."invoiceId" = i.id AND a.status = 'success' AND a.id NOT IN (SELECT "attemptId" FROM "CapturedPaymentException") ORDER BY a.id LIMIT 1) AS aamt
             FROM "SubscriptionInvoice" i
             WHERE i.status = 'paid' AND i."totalKobo" > 0 AND i."paidAt" >= to_timestamp($1 / 1000.0) AND i."paidAt" < to_timestamp($2 / 1000.0)`, [r.startMs, r.endMs]);
        const acc: Record<string, { amt: bigint; n: number }> = {};
        let total = 0n;
        for (const x of rows) {
            const cat = Number(x.n) === 1 ? (Number(x.aamt) === Number(x.amt) ? x.method : "unattributed:attempt_amount_differs") : Number(x.n) === 0 ? "unattributed:no_qualifying_attempt" : "unattributed:multiple_qualifying_attempts";
            acc[cat] ??= { amt: 0n, n: 0 }; acc[cat].amt += BigInt(x.amt); acc[cat].n += 1; total += BigInt(x.amt);
        }
        return { total, acc };
    };
    const assertCash = async (r: InstantRange) => {
        const [got] = await repo.cashCollected([r]);
        const exp = await sqlCash(r);
        assert.equal(got.total.amountKobo, exp.total.toString(), "total cash");
        for (const m of ["checkout", "saved_card", "manual"] as const) assert.deepEqual([got.byMethod[m].amountKobo, got.byMethod[m].count], [(exp.acc[m]?.amt ?? 0n).toString(), exp.acc[m]?.n ?? 0], m);
        for (const u of ["no_qualifying_attempt", "multiple_qualifying_attempts", "attempt_amount_differs"] as const) assert.deepEqual([got.unattributed[u].amountKobo, got.unattributed[u].count], [(exp.acc[`unattributed:${u}`]?.amt ?? 0n).toString(), exp.acc[`unattributed:${u}`]?.n ?? 0], u);
        return got;
    };
    const cell = (c: { amountKobo: string; count: number }) => [c.amountKobo, c.count];

    /* ---------------- P-6 ---------------- */
    describe("P-6 distribution snapshot", () => {
        const snap = async () => { const d = await repo.subscriptionDistribution(); return { total: d.total, trialing: d.byStatus.trialing, active: d.byStatus.active, past_due: d.byStatus.past_due, free: d.byPlan.find(p => p.plan === `ps-${tag}-free`)?.schools ?? 0, pro: d.byPlan.find(p => p.plan === `ps-${tag}-pro`)?.schools ?? 0 }; };
        /** Independent SQL: schools whose NEWEST subscription (by createdAt, id) is live, via NOT EXISTS of a newer row instead of DISTINCT ON. */
        const indep = async () => {
            const rows = await q(`SELECT s.status::text AS status, p.name AS plan FROM "Subscription" s JOIN "School" sc ON sc.id = s."schoolId" JOIN "Plan" p ON p.id = s."planId"
                WHERE s.status IN ('trialing','active','past_due') AND sc."deletedAt" IS NULL
                  AND NOT EXISTS (SELECT 1 FROM "Subscription" n JOIN "School" ns ON ns.id = n."schoolId" WHERE n."schoolId" = s."schoolId" AND n.status IN ('trialing','active','past_due') AND (n."createdAt" > s."createdAt" OR (n."createdAt" = s."createdAt" AND n.id > s.id)))`);
            return rows;
        };
        const ids: string[] = [];
        const clean = async () => {
            await prisma.subscription.deleteMany({ where: { school: { subdomain: { startsWith: `ps-${tag}-d` } } } as never });
            await prisma.school.deleteMany({ where: { subdomain: { startsWith: `ps-${tag}-d` } } });
        };
        const deltaOf = async (create: () => Promise<void>, expected: Record<string, number>) => {
            let last: Record<string, number> = {};
            for (let i = 0; i < 6; i++) {
                const b = await snap(); await create(); const a = await snap(); await clean();
                last = Object.fromEntries(Object.keys(a).map(k => [k, (a as any)[k] - (b as any)[k]]));
                if (Object.keys(a).every(k => last[k] === (expected[k] ?? 0))) return;
            }
            assert.fail(`unexpected delta ${JSON.stringify(last)} vs ${JSON.stringify(expected)}`);
        };
        after(clean);

        it("matches independent SQL (distribution by status and by plan), retried when another file writes between reads", async () => {
            for (let i = 0; i < 8; i++) {
                const b = await indep(); const got = await repo.subscriptionDistribution(); const a = await indep();
                if (JSON.stringify(b) !== JSON.stringify(a)) continue;
                assert.equal(got.total, b.length, "one counted row per school");
                for (const s of ["trialing", "active", "past_due"] as const) assert.equal(got.byStatus[s], b.filter(r => r.status === s).length, s);
                assert.equal(Object.values(got.byStatus).reduce((x, y) => x + y, 0), got.total, "status buckets sum to the total");
                assert.equal(got.byPlan.reduce((x, p) => x + p.schools, 0), got.total, "plan buckets sum to the total");
                return;
            }
            assert.fail("subscriptions kept changing under the test");
        });

        it("Free is counted; a RELEASED school is excluded; two live rows for one school count once (the latest); suspended/cancelled/expired are never counted", async () => {
            await deltaOf(async () => {
                const t = new Date("2001-05-01T00:00:00Z");
                const a = await mkSchool("d-a"); await mkSub(a, planFree, "active", t);                                  // Free, active: counted
                const b = await mkSchool("d-b", new Date()); await mkSub(b, planFree, "active", t);                      // released school: excluded
                const c = await mkSchool("d-c"); await mkSub(c, planPro, "past_due", t);                                 // counted, past_due
                const d = await mkSchool("d-d"); await mkSub(d, planFree, "active", t);                                  // two live rows ...
                await mkSub(d, planPro, "trialing", new Date("2001-06-01T00:00:00Z"));                                  // ... the NEWER one (trialing, Pro) is the one counted
                const e = await mkSchool("d-e"); await mkSub(e, planPro, "suspended", t);                                // not live
                const f = await mkSchool("d-f"); await mkSub(f, planPro, "cancelled", t);                                // not live
                const g = await mkSchool("d-g"); await mkSub(g, planPro, "expired", t);                                  // not live
                ids.push(a, b, c, d, e, f, g);
            }, { total: 3, active: 1, past_due: 1, trialing: 1, free: 1, pro: 2 });
        });

        it("two live rows created at the same instant still count the school ONCE (the tie is broken by id, deterministically)", async () => {
            let ok = false;
            for (let i = 0; i < 6 && !ok; i++) {
                const b0 = await snap();
                const s = await mkSchool("d-h"); const t = new Date("2001-07-01T00:00:00Z");
                const x = await mkSub(s, planPro, "past_due", t), y = await mkSub(s, planFree, "active", t);
                const a0 = await snap();
                const winner = x > y ? "past_due" : "active";           // DISTINCT ON ... createdAt DESC, id DESC keeps the greater id
                const d = (k: keyof typeof a0) => a0[k] - b0[k];
                ok = d("total") === 1 && d(winner) === 1 && d(winner === "active" ? "past_due" : "active") === 0;
                await clean();
            }
            assert.ok(ok, "exactly one of the two same-instant rows (the greater id) was counted");
        });
    });

    /* ---------------- P-9 fixtures F1..F10 ---------------- */
    /* F1-F4 and F8-F10 are produced by driving the REAL BillingEngine (startCheckout, chargeSavedCard, applyPaid, markPaidManually, voidInvoice,
       applyWithoutPayment) against the real database, with deterministic test-only doubles for the payment provider, notifier, audit log,
       encryption and entitlement cache. The engine stamps paidAt = now(); afterwards the engine-written invoices are moved into 2001 (one
       day each) so counts are exact on a shared database. F5-F7 are synthetic by definition (the engine cannot produce them). */
    describe("P-9 cash collected: fixtures F1..F10 (engine-backed where required) and invariants R1..R5", () => {
        type Row = { id: string; schoolId: string };
        const D = (n: number) => `2001-03-${String(n).padStart(2, "0")}`;
        const T = (n: number, h = 10) => new Date(`${D(n)}T${String(h).padStart(2, "0")}:00:00Z`);
        const S: Record<string, { schoolId: string; subscriptionId: string }> = {};
        const inv: Record<string, Row> = {};
        const ENGINE_WINDOW: InstantRange = { startMs: Date.parse("2001-03-01T00:00:00Z"), endMs: Date.parse("2001-04-01T00:00:00Z") };
        const SYN_WINDOW: InstantRange = { startMs: Date.parse("2001-05-01T00:00:00Z"), endMs: Date.parse("2001-06-01T00:00:00Z") };
        let engine: any;
        let chargeStatus: "success" | "failed" = "success";
        const ok = (amountKobo: number, reference: string) => ({ status: "success" as const, reference, amountKobo, currency: "NGN", paidAt: new Date(), channel: "bank", customerEmail: "payer@example.test", reusable: false, metadata: {} });
        const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

        const openInvoice = async (k: string, total: number, o: { periodEnd?: Date } = {}): Promise<Row> => {
            const id = await mkInvoice(S[k], { status: "open", total, issuedAt: new Date(), ...(o.periodEnd ? { periodEnd: o.periodEnd } : {}) });
            return { id, schoolId: S[k].schoolId };
        };
        /** startCheckout through the real engine; returns the pending checkout attempt. */
        const checkout = async (i: Row) => {
            const r = await engine.startCheckout({ invoiceId: i.id, schoolId: i.schoolId, payerEmail: "payer@example.test", callbackUrl: "https://app.test/cb", autoRenew: false });
            const a = await prisma.paymentAttempt.findUniqueOrThrow({ where: { reference: r.reference }, select: { id: true, reference: true, amountKobo: true } });
            return a;
        };
        const payByCheckout = async (i: Row, amount: number) => { const a = await checkout(i); return { a, outcome: await engine.applyPaid(a.id, ok(amount, a.reference)) }; };
        const place = async (i: Row, day: number, hour = 10) => {
            await sql.query(`UPDATE "SubscriptionInvoice" SET "issuedAt" = $2::timestamptz, "paidAt" = CASE WHEN "paidAt" IS NULL THEN NULL ELSE $2::timestamptz END WHERE id = $1`, [i.id, T(day, hour).toISOString()]);
        };
        const setExceptionStatus = async (i: Row, status: "applied_manually" | "dismissed" | "refunded", day: number) => {
            await sql.query(`UPDATE "CapturedPaymentException" SET status = $2::"CapturedPaymentExceptionStatus", "resolvedAt" = $3::timestamptz, resolution = 'test note' WHERE "invoiceId" = $1`, [i.id, status, T(day, 12).toISOString()]);
        };
        const qualifying = async (invoiceId: string) => Number((await q(`SELECT count(*) AS n FROM "PaymentAttempt" a WHERE a."invoiceId" = $1 AND a.status = 'success' AND NOT EXISTS (SELECT 1 FROM "CapturedPaymentException" x WHERE x."attemptId" = a.id)`, [invoiceId]))[0].n);

        before(async () => {
            const { BillingEngine } = await import("../../src/modules/subscriptions/services/billing-engine.service");
            const provider = {
                initializeTransaction: async (p: any) => ({ authorizationUrl: `https://pay.test/${p.reference}`, accessCode: "ac", reference: p.reference }),
                verifyTransaction: async (ref: string) => { throw new Error(`unexpected verify ${ref}`); },
                chargeAuthorization: async (p: any) => chargeStatus === "success"
                    ? ok(p.amountKobo, p.reference)
                    : { status: "failed" as const, reference: p.reference, amountKobo: p.amountKobo, currency: "NGN", paidAt: null, channel: "card", customerEmail: p.customerEmail, gatewayResponse: "declined" },
            };
            engine = new BillingEngine({
                prismaClient: prisma as never, paymentProvider: provider as never,
                encryptionService: { encrypt: (x: string) => x, decrypt: (x: string) => x } as never,
                billingNotifier: { send: async () => undefined } as never, auditService: { log: async () => undefined } as never,
                entitlementsService: { invalidate: () => undefined },
            });
            for (const k of ["f1", "f2", "f3", "f4a", "f4b", "f5", "f6", "f7", "f8", "f9", "f10"]) {
                const schoolId = await mkSchool(`p9-${k}`);
                S[k] = { schoolId, subscriptionId: await mkSub(schoolId, planPro, "active", new Date("2001-01-01T00:00:00Z")) };
            }
            // a saved card for the schools that use the saved-card path (F2, F3)
            for (const k of ["f2", "f3"]) {
                const m = await prisma.paymentMethod.create({ data: { schoolId: S[k].schoolId, authorizationCode: "AUTH_test", checkoutEmail: "payer@example.test" } as never, select: { id: true } });
                await prisma.subscription.update({ where: { id: S[k].subscriptionId }, data: { autoRenew: true, paymentMethodId: m.id } as never });
            }

            // F1 gateway: startCheckout -> applyPaid. checkout 5000.
            inv.f1 = await openInvoice("f1", 5000);
            assert.equal((await payByCheckout(inv.f1, 5000)).outcome, "paid");
            // F2 retry: a saved-card charge is declined (failed attempt), the next charge succeeds. saved_card 6000.
            inv.f2 = await openInvoice("f2", 6000);
            chargeStatus = "failed"; assert.equal(await engine.chargeSavedCard(inv.f2.id), "failed");
            chargeStatus = "success"; assert.equal(await engine.chargeSavedCard(inv.f2.id), "paid");
            // F3 duplicate: a checkout page is open (attempt A pending) while the saved card pays the invoice (attempt B applies it); A is then confirmed by the provider
            // and the engine records a duplicate_payment exception on A. Qualifying attempt: B (saved_card). 7000.
            inv.f3 = await openInvoice("f3", 7000);
            const f3a = await checkout(inv.f3);
            assert.equal(await engine.chargeSavedCard(inv.f3.id), "paid");
            assert.equal(await engine.applyPaid(f3a.id, ok(7000, f3a.reference)), "duplicate");
            // F4a: a checkout is captured AFTER the invoice was voided -> paid_on_void exception, resolved applied_manually; the invoice stays void. No cash.
            inv.f4a = await openInvoice("f4a", 8000);
            const f4a = await checkout(inv.f4a);
            await engine.voidInvoice(inv.f4a.id, "actor-test", "voided before payment");
            assert.equal(await engine.applyPaid(f4a.id, ok(8000, f4a.reference)), "paid_on_void");
            await setExceptionStatus(inv.f4a, "applied_manually", 4);
            // F4b: provider reports a different amount -> amount_mismatch exception (attempt failed); staff then mark the invoice paid manually. manual 9000.
            inv.f4b = await openInvoice("f4b", 9000);
            const f4b = await checkout(inv.f4b);
            assert.equal(await engine.applyPaid(f4b.id, ok(8500, f4b.reference)), "mismatch");
            await engine.markPaidManually(inv.f4b.id, "actor-test", `ref-${tag}-f4b`, "bank transfer");
            await setExceptionStatus(inv.f4b, "applied_manually", 5);
            // F8: (a) paid_on_void on a void invoice, left open for staff; (b) superseded: older invoice X has a pending checkout, a LATER-ending invoice Y is paid first,
            // then X's capture arrives -> the engine voids X and records `superseded`. Neither X nor the void invoice is cash; Y is an ordinary paid invoice (checkout 1600).
            inv.f8a = await openInvoice("f8", 1450);
            const f8a = await checkout(inv.f8a);
            await engine.voidInvoice(inv.f8a.id, "actor-test", "voided before payment");
            assert.equal(await engine.applyPaid(f8a.id, ok(1450, f8a.reference)), "paid_on_void");
            inv.f8x = await openInvoice("f8", 1400, { periodEnd: new Date(Date.now() + 10 * 86_400_000) });
            const f8x = await checkout(inv.f8x);
            await sleep(15);
            inv.f8y = await openInvoice("f8", 1600, { periodEnd: new Date(Date.now() + 40 * 86_400_000) });
            assert.equal((await payByCheckout(inv.f8y, 1600)).outcome, "paid");
            assert.equal(await engine.applyPaid(f8x.id, ok(1400, f8x.reference)), "superseded");
            // F9: two invoices of the same amount, one paid manually, one through the gateway.
            inv.f9m = await openInvoice("f9", 1500);
            await engine.markPaidManually(inv.f9m.id, "actor-test", `ref-${tag}-f9`, "bank transfer");
            inv.f9g = await openInvoice("f9", 1500);
            assert.equal((await payByCheckout(inv.f9g, 1500)).outcome, "paid");
            // F10: a zero-value complimentary invoice applied without payment, a voided invoice, an open invoice.
            inv.f10z = await openInvoice("f10", 0);
            await engine.applyWithoutPayment(inv.f10z.id, "actor-test", "complimentary change");
            inv.f10v = await openInvoice("f10", 1600);
            await engine.voidInvoice(inv.f10v.id, "actor-test", "not needed");
            inv.f10o = await openInvoice("f10", 1700);

            // The engine wrote now(); move each engine-written invoice into its own 2001 day (void/open ones only need an issue date).
            const days: Array<[Row, number]> = [[inv.f1, 1], [inv.f2, 2], [inv.f3, 3], [inv.f4a, 4], [inv.f4b, 5], [inv.f8a, 9], [inv.f8x, 9], [inv.f8y, 13], [inv.f9m, 10], [inv.f9g, 12], [inv.f10z, 11], [inv.f10v, 11], [inv.f10o, 11]];
            for (const [i, d] of days) await place(i, d);
            await sql.query(`UPDATE "CapturedPaymentException" SET "createdAt" = '2001-01-01T00:00:00Z' WHERE "schoolId" IN (SELECT id FROM "School" WHERE subdomain LIKE $1)`, [`ps-${tag}-p9%`]);

            // Synthetic fixtures (the engine cannot produce these): May 2001.
            const syn = async (k: string, total: number, day: number) => mkInvoice(S[k], { status: "paid", total, issuedAt: new Date(`2001-05-0${day}T10:00:00Z`), paidAt: new Date(`2001-05-0${day}T10:00:00Z`) });
            inv.f5 = { id: await syn("f5", 1100, 6), schoolId: S.f5.schoolId };                       // F5: no attempt rows
            inv.f6 = { id: await syn("f6", 1200, 7), schoolId: S.f6.schoolId };                       // F6: two qualifying success attempts, no exception
            await mkAttempt(inv.f6.id, { method: "checkout", amount: 1200 }); await mkAttempt(inv.f6.id, { method: "saved_card", amount: 1200 });
            inv.f7 = { id: await syn("f7", 1300, 8), schoolId: S.f7.schoolId };                       // F7: attempt amount differs from the invoice
            await mkAttempt(inv.f7.id, { method: "checkout", amount: 1250 });
        });

        const dayRange = (d: number) => day(D(d));
        const engineCases: Array<[string, string, number, string, string]> = [
            ["F1 gateway", "f1", 1, "checkout", "5000"],
            ["F2 retry (declined saved-card attempt, then success)", "f2", 2, "saved_card", "6000"],
            ["F3 duplicate success (exception on the duplicate)", "f3", 3, "saved_card", "7000"],
            ["F4b mismatch exception then markPaidManually", "f4b", 5, "manual", "9000"],
            ["F8 Y: the invoice that superseded X is ordinary cash", "f8y", 13, "checkout", "1600"],
            ["F9 manual invoice", "f9m", 10, "manual", "1500"],
            ["F9 gateway invoice", "f9g", 12, "checkout", "1500"],
        ];
        for (const [name, key, d, bucket, amt] of engineCases) {
            it(`${name}: invoice cash ${amt} is attributed to ${bucket}, once, with exactly one qualifying attempt and zero unattributed (R5)`, async () => {
                const got = await assertCash(dayRange(d));
                assert.equal(got.total.amountKobo, amt, "the whole day's cash is exactly this invoice's amountPaidKobo");
                assert.deepEqual(cell(got.byMethod[bucket as keyof typeof got.byMethod]), [amt, 1]);
                for (const u of Object.values(got.unattributed)) assert.deepEqual(cell(u), ["0", 0], "engine-produced: nothing unattributed");
                assert.equal(await qualifying(inv[key].id), 1, "exactly one qualifying attempt");
            });
        }
        const syntheticCases: Array<[string, string, string, string, string]> = [
            ["F5 (synthetic): no qualifying attempt", "f5", "6", "no_qualifying_attempt", "1100"],
            ["F6 (synthetic): ambiguous attribution", "f6", "7", "multiple_qualifying_attempts", "1200"],
            ["F7 (synthetic): attempt amount differs", "f7", "8", "attempt_amount_differs", "1300"],
        ];
        for (const [name, , d, reason, amt] of syntheticCases) {
            it(`${name}: cash ${amt} counted once at the invoice amount, in unattributed/${reason}; no method bucket moves`, async () => {
                const got = await assertCash(day(`2001-05-0${d}`));
                assert.equal(got.total.amountKobo, amt);
                assert.deepEqual(cell(got.unattributed[reason as keyof typeof got.unattributed]), [amt, 1]);
                for (const m of Object.values(got.byMethod)) assert.deepEqual(cell(m), ["0", 0]);
            });
        }

        it("F3: the duplicate's exception exists (P-11) and its attempt does not qualify; the duplicate amount is not cash", async () => {
            const ex = await q(`SELECT kind::text AS kind, "amountKobo" AS amt FROM "CapturedPaymentException" WHERE "invoiceId" = $1`, [inv.f3.id]);
            assert.deepEqual(ex.map(e => [e.kind, Number(e.amt)]), [["duplicate_payment", 7000]]);
            assert.equal((await repo.cashCollected([dayRange(3)]))[0].total.amountKobo, "7000", "once, not 14000");
        });
        it("F4a: a void invoice whose capture was resolved applied_manually contributes NO cash; the exception is a P-11 row only", async () => {
            const row = (await q(`SELECT status::text AS s, "amountPaidKobo" AS paid, "paidAt" FROM "SubscriptionInvoice" WHERE id = $1`, [inv.f4a.id]))[0];
            assert.deepEqual([row.s, Number(row.paid), row.paidAt], ["void", 0, null]);
            const got = await assertCash(dayRange(4)); assert.deepEqual([got.total.amountKobo, got.total.count], ["0", 0]);
            const ex = await q(`SELECT kind::text AS kind, status::text AS st FROM "CapturedPaymentException" WHERE "invoiceId" = $1`, [inv.f4a.id]);
            assert.deepEqual(ex.map(e => [e.kind, e.st]), [["paid_on_void", "applied_manually"]]);
        });
        it("F4b: the failed mismatch attempt and its exception amount are not cash; the manual payment counts once at the invoice total", async () => {
            const att = await q(`SELECT method::text AS m, status::text AS st FROM "PaymentAttempt" WHERE "invoiceId" = $1 ORDER BY method`, [inv.f4b.id]);
            assert.deepEqual(att.map(a => [a.m, a.st]), [["checkout", "failed"], ["manual", "success"]]);
            assert.equal((await repo.cashCollected([dayRange(5)]))[0].byMethod.manual.amountKobo, "9000");
        });
        it("F8: the paid_on_void invoice and the superseded invoice (both void, engine-produced) contribute no cash; both exceptions exist; only Y is cash", async () => {
            for (const i of [inv.f8a, inv.f8x]) {
                const row = (await q(`SELECT status::text AS s, "amountPaidKobo" AS paid, "paidAt" FROM "SubscriptionInvoice" WHERE id = $1`, [i.id]))[0];
                assert.deepEqual([row.s, Number(row.paid), row.paidAt], ["void", 0, null]);
            }
            const kinds = await q(`SELECT kind::text AS kind FROM "CapturedPaymentException" WHERE "invoiceId" = ANY($1) ORDER BY kind`, [[inv.f8a.id, inv.f8x.id]]);
            assert.deepEqual(kinds.map(k => k.kind), ["paid_on_void", "superseded"]);
            const got = await assertCash(dayRange(9)); assert.deepEqual([got.total.amountKobo, got.total.count], ["0", 0], "day 9 holds only the two void invoices");
        });
        it("F10: the engine-applied zero-value invoice, the voided invoice and the open invoice are not cash", async () => {
            const st = await q(`SELECT status::text AS s, "totalKobo" AS t FROM "SubscriptionInvoice" WHERE id = ANY($1) ORDER BY "totalKobo"`, [[inv.f10z.id, inv.f10v.id, inv.f10o.id]]);
            assert.deepEqual(st.map(r => [r.s, Number(r.t)]), [["paid", 0], ["void", 1600], ["open", 1700]]);
            const got = await assertCash(dayRange(11)); assert.deepEqual([got.total.amountKobo, got.total.count], ["0", 0]);
        });

        it("R5: over every engine-produced fixture (F1-F4, F8-F10) the unattributed total is exactly zero and each counted invoice has exactly one qualifying attempt", async () => {
            const got = await assertCash(ENGINE_WINDOW);
            assert.equal(got.total.amountKobo, "31600"); assert.equal(got.total.count, 7);
            for (const u of Object.values(got.unattributed)) assert.deepEqual(cell(u), ["0", 0]);
            assert.deepEqual(cell(got.byMethod.checkout), ["8100", 3]); assert.deepEqual(cell(got.byMethod.saved_card), ["13000", 2]); assert.deepEqual(cell(got.byMethod.manual), ["10500", 2]);
            const paid = await q(`SELECT id FROM "SubscriptionInvoice" WHERE status = 'paid' AND "totalKobo" > 0 AND "paidAt" >= '2001-03-01' AND "paidAt" < '2001-04-01'`);
            assert.equal(paid.length, 7);
            for (const r of paid) assert.equal(await qualifying(r.id), 1, `invoice ${r.id}`);
        });
        it("R1: total cash = sum of methods + unattributed over the fixture windows, and equals independent SQL", async () => {
            for (const w of [ENGINE_WINDOW, SYN_WINDOW, wide]) {
                const got = await assertCash(w);
                const parts = [...Object.values(got.byMethod), ...Object.values(got.unattributed)];
                assert.equal(parts.reduce((n, c) => n + BigInt(c.amountKobo), 0n).toString(), got.total.amountKobo);
                assert.equal(parts.reduce((n, c) => n + c.count, 0), got.total.count);
            }
            const syn = await assertCash(SYN_WINDOW); assert.equal(syn.total.amountKobo, "3600"); assert.equal(syn.total.count, 3);
            const w = await repo.cashCollected([wide]); assert.equal(w[0].total.amountKobo, "35200");
        });
        it("R2: every paid positive invoice is counted exactly once (no join multiplication): count equals the invoice count, not the attempt count", async () => {
            const got = await repo.cashCollected([wide]);
            const n = Number((await q(`SELECT count(*) AS n FROM "SubscriptionInvoice" WHERE status = 'paid' AND "totalKobo" > 0 AND "paidAt" >= '2001-01-01' AND "paidAt" < '2002-01-01'`))[0].n);
            assert.equal(got[0].total.count, n);
            const attempts = Number((await q(`SELECT count(*) AS n FROM "PaymentAttempt" a JOIN "SubscriptionInvoice" i ON i.id = a."invoiceId" WHERE i.status = 'paid' AND i."paidAt" >= '2001-01-01' AND i."paidAt" < '2002-01-01'`))[0].n);
            assert.ok(attempts > n, "the fixtures have more attempts than invoices, so a multiplying join would be caught");
        });
        it("R3: cash is invoice-authoritative: it equals SUM(amountPaidKobo), including the invoice whose attempt amount differs (F7)", async () => {
            const got = await repo.cashCollected([wide]);
            const s = (await q(`SELECT sum("amountPaidKobo")::text AS s FROM "SubscriptionInvoice" WHERE status = 'paid' AND "totalKobo" > 0 AND "paidAt" >= '2001-01-01' AND "paidAt" < '2002-01-01'`))[0].s;
            assert.equal(got[0].total.amountKobo, s);
        });
        it("R4: exception amounts never enter cash (duplicate 7000, paid_on_void 8000 and 1450, mismatch 9000, superseded 1400)", async () => {
            const x = Number((await q(`SELECT sum("amountKobo") AS s FROM "CapturedPaymentException" WHERE "schoolId" IN (SELECT id FROM "School" WHERE subdomain LIKE $1)`, [`ps-${tag}-p9%`]))[0].s);
            assert.equal(x, 7000 + 8000 + 1450 + 9000 + 1400);
            const got = (await repo.cashCollected([wide]))[0];
            assert.equal(got.total.amountKobo, "35200", "only the ten paid invoices; no exception amount");
        });

        it("half-open end: an invoice paid exactly at the end instant belongs to the NEXT period, never both", async () => {
            const s = await mkSchool("p9-edge"); const ss = { schoolId: s, subscriptionId: await mkSub(s, planPro, "active", new Date("2001-01-01T00:00:00Z")) };
            const edge = new Date("2001-04-01T00:00:00.000Z");
            const id = await mkInvoice(ss, { status: "paid", total: 777, issuedAt: edge, paidAt: edge }); await mkAttempt(id, { method: "checkout", amount: 777 });
            const march = (await repo.cashCollected([{ startMs: Date.parse("2001-03-01T00:00:00Z"), endMs: edge.getTime() }]))[0];
            const april = (await repo.cashCollected([{ startMs: edge.getTime(), endMs: Date.parse("2001-05-01T00:00:00Z") }]))[0];
            assert.equal(april.total.amountKobo, "777"); assert.equal(march.total.amountKobo, "31600");
        });

        it("UTC / Africa-Lagos month boundary for paidAt: 22:59:59.999Z is November, 23:00:00Z is December in Lagos; released schools are included", async () => {
            const s = await mkSchool("p9-tz", new Date("2001-12-20T00:00:00Z"));                       // released school: its cash still counts
            const ss = { schoolId: s, subscriptionId: await mkSub(s, planPro, "cancelled", new Date("2001-01-01T00:00:00Z")) };
            for (const [amt, at] of [[101, "2001-11-30T22:59:59.999Z"], [202, "2001-11-30T23:00:00.000Z"], [404, "2001-12-31T22:59:59.999Z"], [808, "2001-12-31T23:00:00.000Z"]] as const) {
                const id = await mkInvoice(ss, { status: "paid", total: amt, issuedAt: new Date(at), paidAt: new Date(at) }); await mkAttempt(id, { method: "manual", amount: amt });
            }
            const lagos = resolvePlatformPeriod({ from: "2001-11-01", to: "2002-02-01", granularity: "month" }, LAGOS, NOW);
            const utc = resolvePlatformPeriod({ from: "2001-11-01", to: "2002-02-01", granularity: "month" }, "UTC", NOW);
            const inL = await repo.cashCollected(lagos.buckets), inU = await repo.cashCollected(utc.buckets);
            const val = (p: typeof lagos, got: typeof inL, key: string) => BigInt(got[p.buckets.findIndex(b => b.key === key)].byMethod.manual.amountKobo);
            // Lagos: Nov = 101 ; Dec = 202 + 404 ; Jan = 808.   UTC: Nov = 101 + 202 ; Dec = 404 + 808 ; Jan = 0 (only the tz fixtures are manual in 2001-11..2002-01)
            assert.deepEqual(["2001-11", "2001-12", "2002-01"].map(k => val(lagos, inL, k)), [101n, 606n, 808n]);
            assert.deepEqual(["2001-11", "2001-12", "2002-01"].map(k => val(utc, inU, k)), [303n, 1212n, 0n]);
            for (const [p, got] of [[lagos, inL], [utc, inU]] as const) for (let i = 0; i < p.buckets.length; i++) { const r = { startMs: p.buckets[i].startMs, endMs: p.buckets[i].endMs }; const exp = await sqlCash(r); assert.equal(got[i].total.amountKobo, exp.total.toString(), `${p.timezone} ${p.buckets[i].key}`); }
        });

        it("an empty window and no ranges: zeros in every cell, never a missing bucket", async () => {
            const r = (await repo.cashCollected([{ startMs: Date.parse("1990-01-01T00:00:00Z"), endMs: Date.parse("1990-02-01T00:00:00Z") }]))[0];
            assert.equal(r.total.amountKobo, "0");
            for (const c of [...Object.values(r.byMethod), ...Object.values(r.unattributed)]) assert.deepEqual(cell(c), ["0", 0]);
            assert.deepEqual(await repo.cashCollected([]), []);
        });

        /* ---------------- P-10 ---------------- */
        describe("P-10 billed (issuedAt)", () => {
            const sqlBilled = async (r: InstantRange) => (await q(
                `SELECT coalesce(sum("totalKobo") FILTER (WHERE status <> 'void'), 0)::text AS billed, coalesce(sum("totalKobo") FILTER (WHERE status = 'void'), 0)::text AS voided,
                        coalesce(sum("totalKobo") FILTER (WHERE status = 'uncollectible'), 0)::text AS unc, count(*) FILTER (WHERE status <> 'void')::int AS n
                 FROM "SubscriptionInvoice" WHERE "totalKobo" > 0 AND "issuedAt" >= to_timestamp($1 / 1000.0) AND "issuedAt" < to_timestamp($2 / 1000.0)`, [r.startMs, r.endMs]))[0];
            it("billed = paid + open + uncollectible by issuedAt with positive value; void and uncollectible reported separately; equals independent SQL", async () => {
                const s = await mkSchool("p10"); const ss = { schoolId: s, subscriptionId: await mkSub(s, planPro, "active", new Date("2001-01-01T00:00:00Z")) };
                const at = new Date("2001-08-15T10:00:00Z");
                await mkInvoice(ss, { status: "paid", total: 100, issuedAt: at, paidAt: new Date("2001-09-01T00:00:00Z") });       // issued in Aug, paid in Sep: counts in Aug billed, Sep cash
                await mkInvoice(ss, { status: "open", total: 200, issuedAt: at });
                await mkInvoice(ss, { status: "uncollectible", total: 400, issuedAt: at });
                await mkInvoice(ss, { status: "void", total: 800, issuedAt: at });
                await mkInvoice(ss, { status: "paid", total: 0, issuedAt: at, paidAt: at });                                       // zero-value: excluded
                const r = day("2001-08-15");
                const got = (await repo.billed([r]))[0], exp = await sqlBilled(r);
                assert.deepEqual([got.billed.amountKobo, got.voided.amountKobo, got.uncollectible.amountKobo, got.billed.count], [exp.billed, exp.voided, exp.unc, exp.n]);
                assert.deepEqual([got.billed.amountKobo, got.voided.amountKobo, got.uncollectible.amountKobo], ["700", "800", "400"]);
                assert.equal((await repo.billed([day("2001-09-01")]))[0].billed.amountKobo, "0", "paidAt does not move invoice value");
            });
            it("UTC / Africa-Lagos month boundary for issuedAt, half-open end, empty and no ranges", async () => {
                const s = await mkSchool("p10-tz"); const ss = { schoolId: s, subscriptionId: await mkSub(s, planPro, "active", new Date("2001-01-01T00:00:00Z")) };
                await mkInvoice(ss, { status: "open", total: 11, issuedAt: new Date("2002-02-28T22:59:59.999Z") });
                await mkInvoice(ss, { status: "open", total: 22, issuedAt: new Date("2002-02-28T23:00:00.000Z") });
                const lagos = resolvePlatformPeriod({ from: "2002-02-01", to: "2002-04-01", granularity: "month" }, LAGOS, NOW);
                const got = await repo.billed(lagos.buckets);
                assert.deepEqual(got.map(g => g.billed.amountKobo), ["11", "22"]);
                for (let i = 0; i < lagos.buckets.length; i++) assert.equal(got[i].billed.amountKobo, (await sqlBilled({ startMs: lagos.buckets[i].startMs, endMs: lagos.buckets[i].endMs })).billed);
                assert.equal((await repo.billed([{ startMs: Date.parse("1990-01-01T00:00:00Z"), endMs: Date.parse("1990-02-01T00:00:00Z") }]))[0].billed.amountKobo, "0");
                assert.deepEqual(await repo.billed([]), []);
            });
        });
    });

    /* ---------------- P-11 ---------------- */
    describe("P-11 exceptions", () => {
        const snapOpen = async () => { const e = await repo.exceptions(day("2001-01-01")); return Object.fromEntries(Object.entries(e.open).flatMap(([k, v]) => [[`${k}_n`, v.count], [`${k}_amt`, Number(v.amountKobo)]])) as Record<string, number>; };
        it("created-in-period by kind and resolved-in-period by resolution are exact and match independent SQL; the open snapshot moves by exactly the open fixtures", async () => {
            const s = await mkSchool("p11"); const ss = { schoolId: s, subscriptionId: await mkSub(s, planPro, "active", new Date("2001-01-01T00:00:00Z")) };
            const i = await mkInvoice(ss, { status: "void", total: 10, issuedAt: new Date("2001-10-01T00:00:00Z") });
            let last = "";
            for (let attempt = 0; attempt < 6; attempt++) {
                const before = await snapOpen();
                const mk = async (o: Parameters<typeof mkException>[3]) => mkException(await mkAttempt(i, { method: "checkout", amount: o.amount }), i, s, o);
                const ids = [
                    await mk({ kind: "paid_on_void", amount: 1000, createdAt: new Date("2001-10-10T10:00:00Z") }),                                                                 // open, created
                    await mk({ kind: "paid_on_void", amount: 2000, createdAt: new Date("2001-10-11T10:00:00Z") }),                                                                 // open, created
                    await mk({ kind: "coupon_exhausted", amount: 300, status: "refunded", createdAt: new Date("2001-10-12T10:00:00Z"), resolvedAt: new Date("2001-10-13T10:00:00Z") }),
                    await mk({ kind: "duplicate_payment", amount: 400, status: "dismissed", createdAt: new Date("2001-09-30T23:59:59Z"), resolvedAt: new Date("2001-10-14T10:00:00Z") }),   // created BEFORE the period, resolved inside
                    await mk({ kind: "superseded", amount: 500, status: "applied_manually", createdAt: new Date("2001-10-15T10:00:00Z"), resolvedAt: new Date("2001-11-01T00:00:00Z") }), // resolved exactly at the END: next period
                ];
                const after = await snapOpen();
                const range = { startMs: Date.parse("2001-10-01T00:00:00Z"), endMs: Date.parse("2001-11-01T00:00:00Z") };
                const got = await repo.exceptions(range);
                const sqlN = async (col: string, extra: string) => (await q(`SELECT ${col} AS k, count(*)::int AS n, coalesce(sum("amountKobo"),0)::text AS a FROM "CapturedPaymentException" WHERE ${extra} AND "createdAt" >= '2001-01-01' GROUP BY 1`));
                const created = await sqlN("kind::text", `"createdAt" >= '2001-10-01' AND "createdAt" < '2001-11-01'`);
                const resolved = await q(`SELECT status::text AS k, count(*)::int AS n, sum("amountKobo")::text AS a FROM "CapturedPaymentException" WHERE status <> 'open' AND "resolvedAt" >= '2001-10-01' AND "resolvedAt" < '2001-11-01' GROUP BY 1`);
                await prisma.capturedPaymentException.deleteMany({ where: { id: { in: ids } } });
                const okOpen = after.paid_on_void_n - before.paid_on_void_n === 2 && after.paid_on_void_amt - before.paid_on_void_amt === 3000;
                for (const k of Object.keys(got.created) as Array<keyof typeof got.created>) {
                    const r = created.find(x => x.k === k);
                    assert.deepEqual(cell(got.created[k]), [r?.a ?? "0", r?.n ?? 0], `created ${k}`);
                }
                assert.deepEqual(cell(got.created.paid_on_void), ["3000", 2]);
                for (const k of ["refunded", "applied_manually", "dismissed"] as const) { const r = resolved.find(x => x.k === k); assert.deepEqual(cell(got.resolved[k]), [r?.a ?? "0", r?.n ?? 0], `resolved ${k}`); }
                assert.deepEqual([cell(got.resolved.refunded), cell(got.resolved.dismissed), cell(got.resolved.applied_manually)], [["300", 1], ["400", 1], ["0", 0]]);
                if (okOpen) return;
                last = JSON.stringify({ before, after });
            }
            assert.fail(`open snapshot kept changing under the test: ${last}`);
        });
        it("exception amounts are never part of billed (P-10) or cash (P-9)", async () => {
            const r = { startMs: Date.parse("2001-10-01T00:00:00Z"), endMs: Date.parse("2001-11-01T00:00:00Z") };
            assert.equal((await repo.cashCollected([r]))[0].total.amountKobo, "0");
            assert.equal((await repo.billed([r]))[0].billed.amountKobo, "0", "the only invoice in this window is void (value reported as voided, not billed)");
        });
    });

    it("QUERY PLAN observations (informational; no index is added in S4)", async () => {
        const plans: Record<string, string> = {};
        const first = async (k: string, text: string) => { plans[k] = (await q(`EXPLAIN ${text}`)).map(r => r["QUERY PLAN"])[0]; };
        await first("p6", `SELECT DISTINCT ON (s."schoolId") s.id FROM "Subscription" s JOIN "School" sc ON sc.id = s."schoolId" WHERE s.status IN ('trialing','active','past_due') AND sc."deletedAt" IS NULL ORDER BY s."schoolId", s."createdAt" DESC, s.id DESC`);
        await first("p9", `SELECT i.id FROM "SubscriptionInvoice" i WHERE i.status = 'paid' AND i."totalKobo" > 0 AND i."paidAt" >= '2001-03-01' AND i."paidAt" < '2001-04-01'`);
        await first("p10", `SELECT i.id FROM "SubscriptionInvoice" i WHERE i."totalKobo" > 0 AND i."issuedAt" >= '2001-03-01' AND i."issuedAt" < '2001-04-01'`);
        await first("p11", `SELECT kind FROM "CapturedPaymentException" WHERE status = 'open'`);
        const rows = { invoices: Number((await q(`SELECT count(*) AS n FROM "SubscriptionInvoice"`))[0].n), subscriptions: Number((await q(`SELECT count(*) AS n FROM "Subscription"`))[0].n) };
        process.stdout.write(`S4_QUERY_PLAN ${JSON.stringify({ rows, plans, note: "tiny CI tables: planner choice here says nothing about production scale" })}\n`);
        assert.ok(Object.values(plans).every(p => p.length > 0));
    });
});
