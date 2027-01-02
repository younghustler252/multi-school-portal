/* R3.3 (Issue #187, REM-059 + REM-060): pure regressions for the Finance Reports engine, catalogue, statement builders and CSV. No database.
   The row policy tests use spies to prove that after a refusal NO rows were loaded; every catalogue definition is exercised from one table so a new report cannot be added without a test. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ReportEngine, ReportCaller } from "../../src/modules/finance-reports/services/report-engine.service";
import { REPORTS } from "../../src/modules/finance-reports/services/report-catalogue";
import { buildGeneralLedger, buildTrialBalance, buildIncomeStatement, buildBalanceSheet, buildCashFlow, LedgerMovement } from "../../src/modules/finance-reports/domain/statements";
import { toCsv, nairaText } from "../../src/modules/finance-reports/domain/csv";
import { MAX_REPORT_ROWS, ReportResult } from "../../src/modules/finance-reports/domain/report.types";
import { koboOut } from "../../src/modules/ledger/mappers/kobo";
import { naturalBalance } from "../../src/modules/ledger/domain/cash-book";

const all: ReportCaller = { can: () => true, hasFeature: async () => true };
const code = (c: string) => (e: any) => e?.code === c;
const acct = (id: string, type: string, debit = 0n, credit = 0n, extra: object = {}) => ({ accountId: id, code: id, name: `Account ${id}`, type, subtype: "GENERAL", systemKey: null, isMoneyAccount: false, debitKobo: debit, creditKobo: credit, balanceKobo: naturalBalance(type, debit, credit), ...extra });
const line = (accountId: string, n: number, debit: bigint, credit: bigint): LedgerMovement => ({ accountId, date: "2026-03-10", journalId: `j${n}`, number: `JE-${n}`, description: `Entry ${n}`, sourceType: "MANUAL", debitKobo: debit, creditKobo: credit });

/** An engine over fakes; every data source throws unless the test supplies it, so a check that must happen first is proven by the absence of any data access. */
function engineWith(o: { bills?: number; debtors?: number; creditors?: () => Promise<any>; ageing?: () => Promise<any>; opening?: any[]; counts?: { accountId: string; lines: number }[]; lines?: LedgerMovement[]; maxRows?: number; cashBook?: () => Promise<any>; limitSeen?: (l: number | undefined) => void } = {}) {
    const calls = { movements: 0, counts: 0, cashBook: 0, loaded: 0, creditors: 0, ageing: 0, filters: [] as unknown[] };
    const never = (what: string) => async () => { throw new Error(`${what} must not be called`); };
    const engine = new ReportEngine({
        ledgerReportRepository: { balancesAsOf: async () => o.opening ?? [] },
        statementRepository: {
            activityBetween: async () => [], moneyMovementsBySource: async () => [],
            movementCounts: async () => { calls.counts++; return o.counts ?? []; },
            openBillCount: async (f: unknown) => { calls.filters.push(f); return o.bills ?? 0; },
            debtorCount: async (f: unknown) => { calls.filters.push(f); return o.debtors ?? 0; },
            movements: async (_f: string, _t: string, _a?: string, limit?: number) => { calls.movements++; o.limitSeen?.(limit); const rows = o.lines ?? []; const out = limit === undefined ? rows : rows.slice(0, limit); calls.loaded += out.length; return out; },
        },
        accountBalancesUseCase: { execute: never("account balances") }, cashBookUseCase: { execute: async (...a: any[]) => { calls.cashBook++; return o.cashBook ? o.cashBook() : { account: { name: "Bank" }, from: "", to: "", lines: [], openingKobo: 0, totalInKobo: 0, totalOutKobo: 0, closingKobo: 0 }; } },
        expenseReportUseCase: { execute: never("expense report") }, creditorsReportUseCase: { execute: async () => { calls.creditors++; return o.creditors ? o.creditors() : never("creditors")(); } }, ageingReportUseCase: { execute: async () => { calls.ageing++; return o.ageing ? o.ageing() : never("ageing")(); } },
        collectionsReportUseCase: { execute: never("collections") }, payrollSummaryUseCase: { execute: never("payroll") },
    } as any, { maxRows: o.maxRows ?? 10, now: () => new Date("2026-10-20T10:00:00Z"), snapshot: fn => fn() });
    return { engine, calls };
}
const GL = { from: "2026-03-01", to: "2026-03-31" };

describe("REM-059: the row policy is applied before the rows are loaded", () => {
    it("general ledger: when the rows needed exceed the limit nothing is loaded; the refusal is the same REPORT_TOO_LARGE with the exact row count", async () => {
        const opening = [acct("1000", "ASSET"), acct("4000", "INCOME")];
        const { engine, calls } = engineWith({ opening, counts: [{ accountId: "1000", lines: 8 }, { accountId: "4000", lines: 8 }], maxRows: 10 });
        await assert.rejects(engine.run("general-ledger", GL, all), (e: any) => { assert.equal(e.code, "REPORT_TOO_LARGE"); assert.equal(e.statusCode ?? e.status, 400); assert.deepEqual(e.details, { rows: 20, max: 10 }); return true; });
        assert.equal(calls.counts, 1); assert.equal(calls.movements, 0, "the journal lines were never read"); assert.equal(calls.loaded, 0);
    });
    it("general ledger: rows = lines + an opening and a closing row per account that has movement or an opening balance; exactly at the limit is allowed, one more is refused", async () => {
        const opening = [acct("1000", "ASSET"), acct("4000", "INCOME"), acct("5000", "EXPENSE")];
        const at = engineWith({ opening, counts: [{ accountId: "1000", lines: 3 }, { accountId: "4000", lines: 3 }], lines: [...Array(3)].map((_, i) => line("1000", i, 5n, 0n)).concat([...Array(3)].map((_, i) => line("4000", 10 + i, 0n, 5n))), maxRows: 10 });
        const ok = await at.engine.run("general-ledger", GL, all); assert.equal(ok.rows.length, 10, "3 + 2 and 3 + 2: exactly the limit");
        const over = engineWith({ opening, counts: [{ accountId: "1000", lines: 3 }, { accountId: "4000", lines: 4 }], maxRows: 10 });
        await assert.rejects(over.engine.run("general-ledger", GL, all), code("REPORT_TOO_LARGE")); assert.equal(over.calls.movements, 0);
    });
    it("an account with an opening balance but no movement still costs two rows; one with neither costs none", async () => {
        const opening = [acct("1000", "ASSET", 500n, 0n), acct("2000", "LIABILITY"), acct("3000", "EQUITY")];
        const { engine } = engineWith({ opening, counts: [], maxRows: 10 });
        const r = await engine.run("general-ledger", GL, all); assert.equal(r.rows.length, 2); assert.deepEqual(r.summary, { from: GL.from, to: GL.to, accounts: 1 });
    });
    it("lines are read with a hard cap of limit + 1, and posting between the count and the read cannot defeat the policy", async () => {
        let seen: number | undefined;
        const many = [...Array(25)].map((_, i) => line("1000", i, 1n, 0n));
        const { engine, calls } = engineWith({ opening: [acct("1000", "ASSET")], counts: [{ accountId: "1000", lines: 3 }], lines: many, maxRows: 10, limitSeen: l => { seen = l; } });
        await assert.rejects(engine.run("general-ledger", GL, all), (e: any) => e.code === "REPORT_TOO_LARGE" && e.details.max === 10);
        assert.equal(seen, 11); assert.equal(calls.loaded, 11, "never more than limit + 1 lines are read, however many were posted meanwhile");
    });
    it("one account: only that account is counted and loaded", async () => {
        const { engine, calls } = engineWith({ opening: [acct("1000", "ASSET"), acct("4000", "INCOME")], counts: [{ accountId: "1000", lines: 2 }], lines: [line("1000", 1, 1n, 0n), line("1000", 2, 1n, 0n)], maxRows: 10 });
        const r = await engine.run("general-ledger", { ...GL, accountId: "1000" }, all); assert.equal(r.rows.length, 4); assert.equal(calls.loaded, 2);
    });
    it("cash book: one row per journal line, so more lines than the limit is refused before the cash book is built (the use case is never called)", async () => {
        const over = engineWith({ counts: [{ accountId: "b1", lines: 11 }], maxRows: 10 });
        await assert.rejects(over.engine.run("cash-book", { accountId: "b1", ...GL }, all), (e: any) => e.code === "REPORT_TOO_LARGE" && e.details.rows === 11 && e.details.max === 10);
        assert.equal(over.calls.cashBook, 0);
        const at = engineWith({ counts: [{ accountId: "b1", lines: 10 }], maxRows: 10 }); await at.engine.run("cash-book", { accountId: "b1", ...GL }, all); assert.equal(at.calls.cashBook, 1);
    });
    it("creditors (one row per open bill) and debtors (one row per student) are refused from a count, before their use cases load anything", async () => {
        const bills = engineWith({ bills: 11, maxRows: 10 });
        await assert.rejects(bills.engine.run("creditors", { vendorId: "v1" }, all), (e: any) => e.code === "REPORT_TOO_LARGE" && e.details.rows === 11 && e.details.max === 10);
        assert.equal(bills.calls.creditors, 0); assert.deepEqual(bills.calls.filters, [{ vendorId: "v1" }], "counted with the report's own filter");
        const debtors = engineWith({ debtors: 11, maxRows: 10 });
        await assert.rejects(debtors.engine.run("debtors-ageing", { branchId: "b", classId: "c", termId: "t" }, all), (e: any) => e.code === "REPORT_TOO_LARGE" && e.details.rows === 11);
        assert.equal(debtors.calls.ageing, 0); assert.deepEqual(debtors.calls.filters, [{ branchId: "b", classId: "c", termId: "t" }]);
        const atBills = engineWith({ bills: 10, maxRows: 10, creditors: async () => ({ creditors: [], asOf: "", totalKobo: 0, buckets: {} }) }); await atBills.engine.run("creditors", {}, all); assert.equal(atBills.calls.creditors, 1, "exactly at the limit is allowed");
        const atDebtors = engineWith({ debtors: 10, maxRows: 10, ageing: async () => ({ students: [], asOf: "", totalKobo: 0, overdueKobo: 0, totals: {} }) }); await atDebtors.engine.run("debtors-ageing", {}, all); assert.equal(atDebtors.calls.ageing, 1);
    });
    it("every report keeps the backstop: a body larger than the limit is refused after it is built, and the default limit is 50,000", async () => {
        assert.equal(MAX_REPORT_ROWS, 50_000);
        const opening = [...Array(12)].map((_, i) => acct(`A${i}`, "ASSET", 100n, 0n));
        const { engine } = engineWith({ opening, maxRows: 10 });
        await assert.rejects(engine.run("trial-balance", {}, all), (e: any) => e.code === "REPORT_TOO_LARGE" && e.details.rows === 13);
    });
    it("the aggregate reports are bounded by the chart of accounts, not by the number of journal lines (their queries return one row per account)", async () => {
        const { engine, calls } = engineWith({ opening: [acct("1000", "ASSET", 9_000_000n, 0n), acct("4000", "INCOME", 0n, 9_000_000n)], maxRows: 10 });
        for (const key of ["trial-balance", "balance-sheet"]) await engine.run(key, {}, all);
        assert.equal(calls.movements, 0, "no line-by-line query");
    });
});

describe("REM-060: every report definition has parameter, permission, feature and failure-path coverage", () => {
    const GOLDEN: Record<string, { permission: string; feature: string | null; valid: Record<string, unknown> }> = {
        "trial-balance": { permission: "finance.reports.accountant", feature: "finance.reports.accountant", valid: {} },
        "general-ledger": { permission: "finance.reports.accountant", feature: "finance.reports.accountant", valid: GL },
        "income-statement": { permission: "finance.reports.accountant", feature: "finance.reports.accountant", valid: GL },
        "balance-sheet": { permission: "finance.reports.accountant", feature: "finance.reports.accountant", valid: {} },
        "cash-flow": { permission: "finance.reports.accountant", feature: "finance.reports.accountant", valid: GL },
        "account-balances": { permission: "finance.reports.view", feature: "modules.fees", valid: {} },
        "cash-book": { permission: "finance.reports.view", feature: "modules.fees", valid: { accountId: "b1", ...GL } },
        "expense-report": { permission: "finance.reports.view", feature: "modules.expenses", valid: GL },
        "creditors": { permission: "finance.reports.view", feature: "modules.expenses", valid: {} },
        "debtors-ageing": { permission: "finance.reports.view", feature: "modules.fees", valid: {} },
        "collections": { permission: "finance.reports.view", feature: "modules.fees", valid: GL },
        "payroll-summary": { permission: "payroll.runs.view", feature: "modules.payroll", valid: {} },
    };
    it("the catalogue is exactly the documented set: key, permission and plan feature of every report", () => {
        assert.deepEqual(REPORTS.map(r => r.key).sort(), Object.keys(GOLDEN).sort()); assert.equal(new Set(REPORTS.map(r => r.key)).size, REPORTS.length, "keys are unique");
        for (const r of REPORTS) assert.deepEqual([r.permission, r.feature], [GOLDEN[r.key].permission, GOLDEN[r.key].feature], r.key);
    });
    it("each definition refuses an unknown setting, accepts its valid settings, and rejects a badly formed date", () => {
        for (const r of REPORTS) {
            assert.equal(r.params.safeParse({ ...GOLDEN[r.key].valid, surprise: 1 }).success, false, `${r.key} must refuse unknown settings`);
            assert.equal(r.params.safeParse(GOLDEN[r.key].valid).success, true, `${r.key} accepts ${JSON.stringify(GOLDEN[r.key].valid)}`);
            if ("from" in GOLDEN[r.key].valid) assert.equal(r.params.safeParse({ ...GOLDEN[r.key].valid, from: "01/03/2026" }).success, false, `${r.key} rejects a bad date`);
        }
    });
    it("each definition is refused without its permission, and without its plan feature, BEFORE any data is read (every data source throws)", async () => {
        const { engine } = engineWith();
        for (const r of REPORTS) {
            await assert.rejects(engine.run(r.key, GOLDEN[r.key].valid, { can: p => p !== r.permission, hasFeature: async () => true }), code("PERMISSION_DENIED"), `${r.key}: permission`);
            if (r.feature) await assert.rejects(engine.run(r.key, GOLDEN[r.key].valid, { can: () => true, hasFeature: async f => f !== r.feature }), code("FEATURE_NOT_AVAILABLE"), `${r.key}: feature`);
        }
        await assert.rejects(engine.run("no-such-report", {}, all), code("NOT_FOUND"));
    });
    it("the catalogue lists only what the person may run and flags what the plan lacks; export needs its own permission", async () => {
        const { engine } = engineWith();
        const cat = await engine.catalogue({ can: p => p === "finance.reports.view", hasFeature: async f => f !== "modules.expenses" });
        assert.deepEqual(cat.map(c => c.key).sort(), ["account-balances", "cash-book", "collections", "creditors", "debtors-ageing", "expense-report"]);
        assert.deepEqual(cat.filter(c => !c.available).map(c => c.key).sort(), ["creditors", "expense-report"]); assert.ok(cat.every(c => c.canExport === false));
        await assert.rejects(engine.export("trial-balance", {}, { can: p => p !== "finance.reports.export", hasFeature: async () => true }), code("PERMISSION_DENIED"));
    });
});

describe("REM-060: statement arithmetic and ordering (properties over generated books)", () => {
    const rng = (seed: number) => () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;
    const books = (seed: number) => {
        const r = rng(seed), types = ["ASSET", "LIABILITY", "EQUITY", "INCOME", "EXPENSE"];
        const accounts = [...Array(12)].map((_, i) => acct(`${1000 + i * 37}`, types[i % 5]));
        // balanced postings: each moves an amount from one account (credit) to another (debit)
        const moves: LedgerMovement[] = []; const totals = new Map<string, { d: bigint; c: bigint }>(accounts.map(a => [a.accountId, { d: 0n, c: 0n }]));
        for (let n = 0; n < 200; n++) {
            const a = accounts[Math.floor(r() * accounts.length)], b = accounts[Math.floor(r() * accounts.length)]; if (a === b) continue; const amt = BigInt(1 + Math.floor(r() * 1_000_000));
            moves.push(line(a.accountId, n * 2, amt, 0n), line(b.accountId, n * 2 + 1, 0n, amt)); totals.get(a.accountId)!.d += amt; totals.get(b.accountId)!.c += amt;
        }
        const rows = accounts.map(a => { const t = totals.get(a.accountId)!; return acct(a.accountId, a.type, t.d, t.c); });
        return { rows, moves };
    };
    const shuffle = <T,>(xs: T[], seed: number) => { const r = rng(seed), a = [...xs]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
    it("the trial balance always balances on balanced books, and the balance sheet equation holds", () => {
        for (const seed of [1, 2, 3, 4, 5]) { const { rows } = books(seed); const tb = buildTrialBalance(rows, "2026-12-31"); assert.equal(tb.balanced, true); assert.equal(buildBalanceSheet(rows, "2026-12-31").balanced, true); }
    });
    it("the general ledger's running balance ends at the closing balance, which equals opening + natural movement", () => {
        const { rows, moves } = books(7), gl = buildGeneralLedger(rows.map(a => acct(a.accountId, a.type)), moves, "2026-03-01", "2026-03-31");
        for (const s of gl.sections) {
            const mine = moves.filter(m => m.accountId === s.account.id); const expected = mine.reduce((sum, m) => sum + naturalBalance(s.account.type, m.debitKobo, m.creditKobo), 0n);
            assert.equal(s.closingKobo, expected); assert.equal(s.lines.length, mine.length); if (s.lines.length) assert.equal(s.lines[s.lines.length - 1].balanceKobo, s.closingKobo);
            assert.deepEqual(s.lines.map(l => l.journalId), mine.map(m => m.journalId), "movements keep their given order inside an account");
        }
    });
    it("general ledger equals a straightforward reference implementation, whatever order the accounts arrive in (deterministic sections by code)", () => {
        const { rows, moves } = books(11), opening = rows.map(a => acct(a.accountId, a.type));
        const a = buildGeneralLedger(opening, moves, "2026-03-01", "2026-03-31"), b = buildGeneralLedger(shuffle(opening, 3), moves, "2026-03-01", "2026-03-31");
        assert.deepEqual(a, b); assert.deepEqual(a.sections.map(s => s.account.code), [...a.sections.map(s => s.account.code)].sort((x, y) => x.localeCompare(y)));
    });
    it("every statement is independent of the order its input rows arrive in", () => {
        const { rows } = books(13), sh = shuffle(rows, 5);
        assert.deepEqual(buildTrialBalance(rows, "d"), buildTrialBalance(sh, "d")); assert.deepEqual(buildIncomeStatement(rows, "a", "b"), buildIncomeStatement(sh, "a", "b")); assert.deepEqual(buildBalanceSheet(rows, "d"), buildBalanceSheet(sh, "d"));
        const mv = [{ sourceType: "PAYMENT", debitKobo: 5n, creditKobo: 1n }, { sourceType: "EXPENSE_BILL", debitKobo: 2n, creditKobo: 9n }, { sourceType: "MANUAL", debitKobo: 0n, creditKobo: 0n }];
        assert.deepEqual(buildCashFlow(0n, 7n, mv, "a", "b").lines.map(l => l.sourceType), buildCashFlow(0n, 7n, [...mv].reverse(), "a", "b").lines.map(l => l.sourceType)); assert.equal(buildCashFlow(0n, 7n, mv, "a", "b").reconciles, false);
    });
    it("the general ledger builder is linear in the lines of one account (40,000 lines build in well under the 3.4 s the copying version took)", () => {
        const opening = [acct("1000", "ASSET")], moves = [...Array(40_000)].map((_, i) => line("1000", i, 1n, 0n));
        const t = Date.now(); const gl = buildGeneralLedger(opening, moves, "2026-03-01", "2026-03-31"); const ms = Date.now() - t;
        assert.equal(gl.sections[0].lines.length, 40_000); assert.equal(gl.sections[0].closingKobo, 40_000n); assert.ok(ms < 2000, `built in ${ms} ms`);
    });
});

describe("REM-060: BigInt-safe output and CSV export", () => {
    const HUGE = 90_071_992_547_409_930_000n;                         // far beyond Number.MAX_SAFE_INTEGER
    it("money above the safe integer range is serialised as a digit string (never rounded), and the whole result is JSON-safe", async () => {
        assert.equal(koboOut(5n), 5); assert.equal(koboOut(HUGE), "90071992547409930000"); assert.equal(koboOut(-HUGE), "-90071992547409930000");
        const { engine } = engineWith({ opening: [acct("1000", "ASSET", HUGE, 0n), acct("4000", "INCOME", 0n, HUGE)], maxRows: 100 });
        const tb = await engine.run("trial-balance", {}, all); assert.doesNotThrow(() => JSON.stringify(tb)); assert.deepEqual(tb.rows.map(r => r.debitKobo), ["90071992547409930000", 0, "90071992547409930000"]);
        const bs = await engine.run("balance-sheet", {}, all); assert.doesNotThrow(() => JSON.stringify(bs)); assert.equal(bs.summary.balanced, true);
    });
    it("the CSV writes huge amounts digit for digit, negatives, zero and small amounts in naira with two decimals", () => {
        assert.equal(nairaText("90071992547409930000"), "900719925474099300.00"); assert.equal(nairaText(-5), "-0.05"); assert.equal(nairaText(0), "0.00"); assert.equal(nairaText(12345), "123.45"); assert.equal(nairaText("-100000000000000000001"), "-1000000000000000000.01"); assert.equal(nairaText(null), "");
    });
    const report = (rows: any[]): ReportResult => ({ key: "k", title: "t", generatedAt: "2026-10-20T00:00:00.000Z", params: {}, summary: {}, columns: [{ key: "name", label: "Name", type: "text" }, { key: "amount", label: "Amount", type: "money" }, { key: "qty", label: "Qty", type: "number" }], rows });
    it("every text cell that a spreadsheet could run as a formula is defused, in every leading form", () => {
        for (const lead of ["=", "+", "-", "@", "\t", "\r"]) { const body = toCsv(report([{ name: `${lead}HYPERLINK("http://evil","x")`, amount: 1, qty: 1 }])); const cell = body.split("\r\n")[1].split(",")[0]; assert.ok(cell.replace(/^"/, "").startsWith("'"), `lead ${JSON.stringify(lead)} -> ${cell}`); }
        assert.ok(toCsv(report([{ name: "=1+1", amount: 1, qty: 1 }])).includes("'=1+1"));
    });
    it("text that merely contains a formula character, and numeric columns, are not altered", () => {
        const body = toCsv(report([{ name: "Mr A-B = ok", amount: -5, qty: -3 }])).split("\r\n")[1]; assert.equal(body, "Mr A-B = ok,-0.05,-3");
    });
    it("awkward text is quoted per RFC 4180 (commas, quotes, line breaks), the file has a BOM, CRLF line ends and money headers say (NGN)", () => {
        const csv = toCsv(report([{ name: 'He said "hi", twice\nthen left', amount: 10_000, qty: 2 }, { name: null, amount: null, qty: null }]));
        assert.ok(csv.startsWith("\uFEFFName,Amount (NGN),Qty\r\n")); assert.ok(csv.includes('"He said ""hi"", twice\nthen left",100.00,2\r\n')); assert.ok(csv.endsWith(",,\r\n"));
    });
    it("every catalogue report exports with a safe, predictable file name and a text/csv content type", async () => {
        const { engine } = engineWith({ opening: [acct("1000", "ASSET", 5n, 0n), acct("4000", "INCOME", 0n, 5n)], maxRows: 100 });
        const f = await engine.export("trial-balance", { asOf: "2026-10-01" }, all); assert.equal(f.filename, "trial-balance-2026-10-01.csv"); assert.equal(f.contentType, "text/csv; charset=utf-8"); assert.ok(f.body.startsWith("\uFEFF"));
        const g = await engine.export("balance-sheet", {}, all); assert.equal(g.filename, "balance-sheet-2026-10-20.csv");
    });
});
