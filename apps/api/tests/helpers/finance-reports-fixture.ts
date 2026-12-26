/* Shared fixture for the Finance Reports PostgreSQL + Express tests (R3.3): the real app, a real tenant schema, real plan entitlements and the real PostingService.
   Nothing is mocked. Large ledgers are seeded with set-based SQL in one transaction (the balance triggers still run). */
import assert from "node:assert/strict";
import { Pool } from "pg";
import { buildFinanceWorld, FinanceWorld, Persona, HttpResult } from "./finance-http-world";
import { testDatabaseUrl } from "./test-database";

export const Y = new Date().getUTCFullYear() - 1;
export const d = (month: number, day: number) => `${Y}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
export const REPORT_PERMS = ["finance.reports.view", "finance.reports.accountant", "finance.reports.export"] as const;

export type ReportsFx = Awaited<ReturnType<typeof reportsWorld>>;

/** The plan features the report routes depend on. Keys the test database may not have yet are defined here (a definition is public, platform-wide data). */
const FEATURES: { key: string; name: string }[] = [
    { key: "modules.fees", name: "Fee management" }, { key: "modules.expenses", name: "Expenses and bills" }, { key: "finance.reports.accountant", name: "Accountant reports (ledger, trial balance, statements)" },
];

export async function reportsWorld(options: { features?: Record<string, boolean> } = {}) {
    const w: FinanceWorld = await buildFinanceWorld();
    const { prisma } = await import("../../src/infrastructure/database/prisma/prisma.client");
    for (const f of FEATURES) await prisma.featureDefinition.upsert({ where: { key: f.key }, update: {}, create: { key: f.key, kind: "BOOLEAN", module: "finance", name: f.name, isActive: true } });

    /** Switches plan features for a school's plan: true grants, false removes the grant. */
    const setFeatures = async (schoolId: string, grants: Record<string, boolean>) => {
        const sub = await prisma.subscription.findFirst({ where: { schoolId } }); assert.ok(sub, "the school has a subscription");
        for (const [featureKey, on] of Object.entries(grants)) {
            const have = await prisma.planEntitlement.findFirst({ where: { planId: sub.planId, featureKey } });
            if (on && !have) await prisma.planEntitlement.create({ data: { planId: sub.planId, featureKey, boolValue: true } });
            else if (on && have) await prisma.planEntitlement.updateMany({ where: { planId: sub.planId, featureKey }, data: { boolValue: true } });
            else if (!on && have) await prisma.planEntitlement.deleteMany({ where: { planId: sub.planId, featureKey } });
        }
        w.resolve<any>("entitlementsService").invalidate(schoolId);
        return sub.planId as string;
    };
    await setFeatures(w.schoolId, { "modules.fees": true, "finance.reports.accountant": true, "modules.expenses": true, ...(options.features ?? {}) });

    const P = {
        admin: await w.addPersona({ label: "admin", grantsAll: true }),
        viewer: await w.addPersona({ label: "viewer", permissions: ["finance.reports.view"] }),
        accountant: await w.addPersona({ label: "accountant", permissions: ["finance.reports.view", "finance.reports.accountant"] }),
        exporter: await w.addPersona({ label: "exporter", permissions: ["finance.reports.view", "finance.reports.accountant", "finance.reports.export"] }),
        viewExport: await w.addPersona({ label: "viewexport", permissions: ["finance.reports.view", "finance.reports.export"] }),
        nobody: await w.addPersona({ label: "nobody", permissions: [] }),
    };

    const j = (r: HttpResult) => r.body?.data;
    const code = (r: HttpResult) => r.body?.code;
    const ok = (r: HttpResult, status = 200) => { assert.equal(r.status, status, `expected ${status}, got ${r.status}: ${r.raw.slice(0, 400)}`); return r; };
    const sql = <T = any>(q: string, ...a: unknown[]) => w.run(async () => (await w.db().$queryRawUnsafe(q, ...a)) as T);
    const get = (path: string, p: Persona | null, o: { host?: string } = {}) => w.request("GET", `/finance${path}`, { token: p?.token, host: o.host });

    let n = 0;
    const newAccount = (type: "ASSET" | "INCOME" | "EXPENSE" | "LIABILITY", o: { name?: string; money?: boolean } = {}) => w.run(async () =>
        (await w.db().ledgerAccount.create({ data: { code: `${{ ASSET: 1, LIABILITY: 2, INCOME: 4, EXPENSE: 5 }[type]}${String(++n + 500).padStart(3, "0")}`, name: o.name ?? `${type} ${n}`, type, subtype: o.money ? "BANK" : "GENERAL", isMoneyAccount: o.money ?? false } })).id as string);
    const period = (year: number, month: number) => w.run(async () => {
        const name = `${year}-${String(month).padStart(2, "0")}`;
        return (await w.db().financePeriod.upsert({ where: { name }, update: {}, create: { name, startDate: new Date(Date.UTC(year, month - 1, 1)), endDate: new Date(Date.UTC(year, month, 0)) } })).id as string;
    });
    let sid = 0;
    /** A real, balanced journal through the real PostingService: debit one account, credit another. */
    const post = (date: string, amountKobo: bigint, debitAccountId: string, creditAccountId: string, description = "Posted entry") => w.run(async () =>
        (await w.resolve<any>("postingService").post({ entryDate: date, description, sourceType: "MANUAL", sourceId: `reports-fixture-${++sid}`, purpose: "FIXTURE", actorUserId: "seed",
            lines: [{ accountId: debitAccountId, debitKobo: amountKobo }, { accountId: creditAccountId, creditKobo: amountKobo }] })).journal.id as string);

    /**
     * `entries` balanced two-line journals (debit `debitAccountId`, credit `creditAccountId`) spread over `spanDays` days from `startDate`, in ONE transaction by set-based SQL.
     * The balance triggers still run. Journal numbers and ids are prefixed so repeated calls never collide.
     */
    async function seedJournals(o: { entries: number; debitAccountId: string; creditAccountId: string; startDate: string; spanDays: number; periodId: string; tag?: string; amountKobo?: number }) {
        const tag = o.tag ?? `S${++sid}`, pool = new Pool({ connectionString: testDatabaseUrl, max: 1 }), c = await pool.connect();
        try {
            await c.query("BEGIN"); await c.query(`SET LOCAL search_path TO "${w.schemaName}"`);
            await c.query(`INSERT INTO "JournalEntry" (id, number, "entryDate", "periodId", description, "sourceType", purpose, "idempotencyKey", "totalKobo")
                           SELECT $1 || '-' || g, $1 || '-' || lpad(g::text, 8, '0'), $2::date + (g % $3::int), $4, 'Seeded entry ' || g, 'MANUAL', 'SEED', $1 || '-key-' || g, $5::bigint FROM generate_series(1, $6::int) g`,
                [tag, o.startDate, o.spanDays, o.periodId, o.amountKobo ?? 1000, o.entries]);
            await c.query(`INSERT INTO "JournalLine" (id, "journalId", "lineNumber", "ledgerAccountId", "debitKobo", "creditKobo")
                           SELECT $1 || '-' || g || '-1', $1 || '-' || g, 1, $2, $4::bigint, 0 FROM generate_series(1, $5::int) g
                           UNION ALL SELECT $1 || '-' || g || '-2', $1 || '-' || g, 2, $3, 0, $4::bigint FROM generate_series(1, $5::int) g`,
                [tag, o.debitAccountId, o.creditAccountId, o.amountKobo ?? 1000, o.entries]);
            await c.query("COMMIT");
        } catch (e) { await c.query("ROLLBACK").catch(() => undefined); throw e; } finally { c.release(); await pool.end(); }
        return { lines: o.entries * 2 };
    }

    return { w, P, j, code, ok, sql, get, setFeatures, newAccount, period, post, seedJournals, prisma };
}
