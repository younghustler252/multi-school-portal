/* Shared fixture for the bank reconciliation PostgreSQL + Express tests (R3.2 Part 2): the real app, real tenant schema, real PostingService.
   Nothing is mocked. Each test builds its own bank account, so no test depends on another's rows. */
import assert from "node:assert/strict";
import { Pool } from "pg";
import { buildFinanceWorld, FinanceWorld, Persona, HttpResult } from "./finance-http-world";
import { testDatabaseUrl } from "./test-database";

export const FEATURE = "finance.bank_reconciliation";
export const PERM = (s: string) => `finance.bank_reconciliation.${s}`;
export const Y = new Date().getUTCFullYear() - 1;
export const d = (month: number, day: number) => `${Y}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
export interface CsvRow { date: string; desc: string; amount: string; ref?: string; bal?: string }
export const csv = (rows: CsvRow[], withBalance = true) =>
    `Date,Description,Reference,Amount${withBalance ? ",Balance" : ""}\n${rows.map(r => `${r.date},${r.desc},${r.ref ?? ""},${r.amount}${withBalance ? `,${r.bal ?? ""}` : ""}`).join("\n")}\n`;

export type Recon = Awaited<ReturnType<typeof reconWorld>>;

export async function reconWorld() {
    const w: FinanceWorld = await buildFinanceWorld();
    const { prisma } = await import("../../src/infrastructure/database/prisma/prisma.client");
    const entitle = async (schoolId: string, on: boolean) => {
        await prisma.featureDefinition.upsert({ where: { key: FEATURE }, update: {}, create: { key: FEATURE, kind: "BOOLEAN", module: "finance", name: "Bank reconciliation", isActive: true } });
        const sub = await prisma.subscription.findFirst({ where: { schoolId } }); assert.ok(sub);
        const have = await prisma.planEntitlement.findFirst({ where: { planId: sub.planId, featureKey: FEATURE } });
        if (have) await prisma.planEntitlement.updateMany({ where: { planId: sub.planId, featureKey: FEATURE }, data: { boolValue: on } });
        else await prisma.planEntitlement.create({ data: { planId: sub.planId, featureKey: FEATURE, boolValue: on } });
        w.resolve<any>("entitlementsService").invalidate(schoolId);
    };
    await entitle(w.schoolId, true);

    const P = {
        admin: await w.addPersona({ label: "admin", grantsAll: true }),
        viewer: await w.addPersona({ label: "viewer", permissions: [PERM("view")] }),
        importer: await w.addPersona({ label: "importer", permissions: [PERM("view"), PERM("import")] }),
        matcher: await w.addPersona({ label: "matcher", permissions: [PERM("view"), PERM("match")] }),
        poster: await w.addPersona({ label: "poster", permissions: [PERM("view"), PERM("post")] }),
        completer: await w.addPersona({ label: "completer", permissions: [PERM("view"), PERM("complete")] }),
        nobody: await w.addPersona({ label: "nobody", permissions: [] }),
        ownOnly: await w.addPersona({ label: "ownonly", permissions: [{ key: PERM("view"), scope: "OWN" }, { key: PERM("import"), scope: "OWN" }] }),
    };

    const j = (r: HttpResult) => r.body?.data;
    const code = (r: HttpResult) => r.body?.code;
    const ok = (r: HttpResult, ...status: number[]) => { const allowed = status.length ? status : [200, 201]; assert.ok(allowed.includes(r.status), `expected ${allowed}, got ${r.status}: ${r.raw.slice(0, 400)}`); return r; };
    const sql = <T = any>(q: string, ...a: unknown[]) => w.run(async () => (await w.db().$queryRawUnsafe(q, ...a)) as T);
    const as = (p: Persona) => p.token;
    const base = "/finance/reconciliation";
    const req = (method: string, path: string, p: Persona | null, body?: unknown) => w.request(method, `${base}${path}`, { token: p?.token, body });

    let n = 0;
    const newAccount = (label = "Bank") => w.run(async () => (await w.db().ledgerAccount.create({ data: { code: `12${String(++n).padStart(3, "0")}`, name: `${label} ${n}`, type: "ASSET", subtype: "BANK", isMoneyAccount: true } })).id as string);
    const period = (month: number) => w.run(async () => {
        const name = `${Y}-${String(month).padStart(2, "0")}`;
        const row = await w.db().financePeriod.upsert({ where: { name }, update: {}, create: { name, startDate: new Date(Date.UTC(Y, month - 1, 1)), endDate: new Date(Date.UTC(Y, month, 0)) } });
        return row.id as string;
    });
    let sid = 0;
    /** A real journal on the bank account: money in is positive, money out negative, against the general liability account. */
    const book = (account: string, date: string, signedKobo: bigint, description = "Book entry") => w.run(async () => {
        const abs = signedKobo < 0n ? -signedKobo : signedKobo;
        const posted = await w.resolve<any>("postingService").post({
            entryDate: date, description, sourceType: "MANUAL", sourceId: `recon-fixture-${++sid}`, purpose: "FIXTURE", actorUserId: "seed",
            lines: [{ accountId: account, ...(signedKobo > 0n ? { debitKobo: abs } : { creditKobo: abs }) }, { accountId: w.accounts.generalLiability, ...(signedKobo > 0n ? { creditKobo: abs } : { debitKobo: abs }) }],
        });
        return { journalId: posted.journal.id as string, lineId: posted.journal.lines.find((l: any) => l.accountId === account).id as string };
    });
    const importCsv = (account: string, rows: CsvRow[], o: { as?: Persona; withBalance?: boolean; extra?: Record<string, unknown> } = {}) =>
        req("POST", "/statements", o.as ?? P.admin, { ledgerAccountId: account, csv: csv(rows, o.withBalance ?? true), ...o.extra });
    const importLines = (account: string, lines: { date: string; description: string; amountKobo: number; balanceKobo?: number; reference?: string }[], o: { extra?: Record<string, unknown> } = {}) =>
        req("POST", "/statements", P.admin, { ledgerAccountId: account, lines, ...o.extra });
    const bankLines = async (account: string, status = "all"): Promise<any[]> => j(ok(await req("GET", `/bank-lines?accountId=${account}&status=${status}&limit=200`, P.admin)));
    const match = (account: string, bankLineIds: string[], journalLineIds: string[], as?: Persona) => req("POST", "/matches", as ?? P.admin, { ledgerAccountId: account, bankLineIds, journalLineIds });
    const summary = (account: string, periodId: string, typed?: string) => req("GET", `/summary?accountId=${account}&periodId=${periodId}${typed ? `&statementBalanceKobo=${typed}` : ""}`, P.admin);
    const complete = (account: string, periodId: string, extra: Record<string, unknown> = {}, as?: Persona) => req("POST", "/reconciliations", as ?? P.admin, { ledgerAccountId: account, periodId, ...extra });
    const reopen = (id: string, as?: Persona) => req("POST", `/reconciliations/${id}/reopen`, as ?? P.admin, { reason: "fix a mistake" });

    /** March of last year, one imported line matched to one journal line, balances agreeing: a month that can be signed off. */
    async function readyMonth(o: { month?: number } = {}) {
        const month = o.month ?? 3, account = await newAccount(), periodId = await period(month);
        const b1 = await book(account, d(month, 10), 100_000n, "Fees received");
        ok(await importCsv(account, [{ date: d(month, 10), desc: "Fees received", amount: "1000.00", bal: "1000.00" }]));
        const [line] = await bankLines(account);
        const m = j(ok(await match(account, [line.id], [b1.lineId])));
        return { account, periodId, month, journalLineId: b1.lineId, bankLineId: line.id as string, matchId: m.id as string };
    }

    /* ---- independent PostgreSQL connection: stop one request at a known point, see the other queued ---- */
    const table = (name: string) => `"${w.schemaName}"."${name}"`;
    const until = async (what: string, cond: () => Promise<boolean>) => {
        const deadline = Date.now() + 10_000;
        while (!(await cond())) { if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`); await new Promise(r => setTimeout(r, 20)); }
    };
    /** Holds SHARE on a tenant table (reads pass, writes wait) while `fn` runs, from a connection of its own. */
    async function whileWritesBlocked(name: string, fn: (observer: Pool, blocked: () => Promise<boolean>, release: () => Promise<void>) => Promise<void>) {
        const observer = new Pool({ connectionString: testDatabaseUrl, max: 2 }); const holder = await observer.connect(); let held = false;
        const release = async () => { if (held) { held = false; await holder.query("ROLLBACK"); } };
        try {
            await holder.query("BEGIN"); held = true; await holder.query(`LOCK TABLE ${table(name)} IN SHARE MODE`);
            await fn(observer, async () => (await observer.query(`SELECT 1 FROM pg_locks WHERE relation = $1::regclass AND NOT granted`, [table(name)])).rows.length > 0, release);
        } finally { await release(); holder.release(); await observer.end(); }
    }
    /** True while some backend is waiting on a row lock for the bank account (FOR SHARE = a mutation, FOR NO KEY UPDATE = a sign-off or reopen). */
    const waitingOnAccountLock = async (observer: Pool, mode: "FOR SHARE" | "FOR NO KEY UPDATE") =>
        (await observer.query(`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE '%LedgerAccount%' AND query ILIKE $1`, [`%${mode}%`])).rows.length > 0;

    /**
     * `first` is stopped at its write on `blockTable` (holding whatever locks it took before that write); `second` is then fired and must queue on the account lock;
     * releasing lets both finish. Returns both HTTP results.
     */
    async function race(o: { blockTable: string; first: () => Promise<HttpResult>; second: () => Promise<HttpResult>; secondWaitsFor: "FOR SHARE" | "FOR NO KEY UPDATE" }) {
        let first!: Promise<HttpResult>, second!: Promise<HttpResult>, secondDone = false;
        await whileWritesBlocked(o.blockTable, async (observer, blocked, release) => {
            first = o.first();
            await until("the first request to stop at its write", blocked);
            second = o.second(); void second.then(() => { secondDone = true; });
            await until("the second request to queue on the account lock", async () => { assert.equal(secondDone, false, "the second request finished while the first was still in progress"); return waitingOnAccountLock(observer, o.secondWaitsFor); });
            await release();
        });
        return { first: await first, second: await second };
    }

    const reconciliations = (account: string) => sql(`SELECT id FROM "BankReconciliation" WHERE "ledgerAccountId" = $1`, account);
    const counts = async (account: string) => (await sql(
        `SELECT (SELECT count(*)::int FROM "BankStatement" WHERE "ledgerAccountId" = $1) AS statements, (SELECT count(*)::int FROM "BankStatementLine" WHERE "ledgerAccountId" = $1) AS lines,
                (SELECT count(*)::int FROM "BankMatchGroup" WHERE "ledgerAccountId" = $1) AS groups,
                (SELECT count(*)::int FROM "BankMatchedJournalLine" m JOIN "BankMatchGroup" g ON g.id = m."groupId" WHERE g."ledgerAccountId" = $1) AS "journalClaims",
                (SELECT count(*)::int FROM "BankReconciliation" WHERE "ledgerAccountId" = $1) AS reconciliations`, account))[0] as { statements: number; lines: number; groups: number; journalClaims: number; reconciliations: number };

    return { w, P, j, code, ok, sql, as, req, newAccount, period, book, importCsv, importLines, bankLines, match, summary, complete, reopen, readyMonth, race, whileWritesBlocked, until, reconciliations, counts, entitle, prisma, waitingOnAccountLock };
}
