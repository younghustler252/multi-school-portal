/* R3.3 (REM-059): the expense and collection reports sum in SQL. These tests pin the contract the row-by-row builders produced
   (keys, labels, counts, totals, order) on a real tenant schema. Runs only with TEST_DATABASE_URL. */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { dbTestsEnabled, skipReason, mainBranchId } from "../helpers/test-database";
import { reportsWorld, ReportsFx, d, Y } from "../helpers/finance-reports-fixture";

if (process.env.CI && !dbTestsEnabled) throw new Error("CI must provide TEST_DATABASE_URL: the finance report tests must not be skipped there");

describe("expense and collection totals from SQL (REM-059)", { skip: dbTestsEnabled ? false : skipReason }, () => {
    let r: ReportsFx;
    const ids: Record<string, string> = {};
    const exec = (name: "expenseReportUseCase" | "collectionsReportUseCase", q: object) => r.w.run(async () => r.w.resolve<any>(name).execute(q));
    const date = (m: number, day: number) => new Date(`${d(m, day)}T00:00:00.000Z`);

    before(async () => {
        r = await reportsWorld();
        const expenseA = await r.newAccount("EXPENSE", { name: "Alpha" }), expenseB = await r.newAccount("EXPENSE", { name: "Beta" });
        const bank = await r.newAccount("ASSET", { name: "Bank", money: true });
        Object.assign(ids, { expenseA, expenseB });
        await r.w.run(async () => {
            const db = r.w.db();
            const branchId = await mainBranchId(db);
            const session = await db.session.create({ data: { name: `${Y}`, startDate: date(1, 1), endDate: date(12, 31) } });
            const term = await db.term.create({ data: { sessionId: session.id, name: "first", startDate: date(1, 1), endDate: date(4, 30) } });
            const vendor = await db.vendor.create({ data: { name: "Paper Co" } });
            Object.assign(ids, { branchId, termId: term.id, vendorId: vendor.id });

            const expense = (status: string, day: Date, lines: [string, bigint][], o: { vendorId?: string; termId?: string } = {}) => db.expense.create({ data: {
                kind: "BILL", status: status as any, description: "x", expenseDate: day, totalKobo: lines.reduce((s, l) => s + l[1], 0n), requestedById: "seed", ...o,
                lines: { create: lines.map(([ledgerAccountId, amountKobo]) => ({ ledgerAccountId, amountKobo, description: "l" })) },
            } });
            await expense("APPROVED", date(1, 1), [[expenseA, 100n], [expenseA, 200n], [expenseB, 50n]], { vendorId: vendor.id, termId: term.id });
            await expense("PAID", date(2, 10), [[expenseB, 250n]]);                                    // ties Alpha on total: ordered by label
            await expense("PARTIALLY_PAID", date(2, 28), [[expenseA, 7n]], { vendorId: vendor.id });
            await expense("DRAFT", date(2, 1), [[expenseA, 9_999n]]);                                  // never counted
            await expense("APPROVED", new Date(Date.UTC(Y - 1, 11, 31)), [[expenseA, 9_999n]]);        // outside the range

            const cls = await db.class.create({ data: { name: "JSS 1", branchId } });
            const student = await db.student.create({ data: { firstName: "Ada", lastName: "Obi", branchId } });
            let n = 0;
            const invoice = async (classId: string | null) => (await db.feeInvoice.create({ data: { invoiceNumber: `AGG-${++n}`, studentId: student.id, classId, status: "unpaid", issueDate: date(1, 1), subtotalKobo: 100_000n, totalKobo: 100_000n, balanceKobo: 100_000n } })).id;
            const withClass = await invoice(cls.id), withClass2 = await invoice(cls.id), noClass = await invoice(null);

            const payment = (o: { method: string; paidAt: Date; branchId?: string; status?: string }, allocations: [string | null, bigint, boolean?][]) => db.payment.create({ data: {
                method: o.method as any, status: (o.status ?? "CONFIRMED") as any, paidAt: o.paidAt, branchId: o.branchId, accountId: bank,
                amountKobo: allocations.filter(a => !a[2]).reduce((s, a) => s + a[1], 0n),
                allocations: { create: allocations.map(([invoiceId, amountKobo, reversed]) => ({ invoiceId, amountKobo, studentId: student.id, reversedAt: reversed ? date(3, 30) : null })) },
            } });
            // two invoices of one class in one payment count once; credit is its own line in the class view; a reversed allocation is ignored
            await payment({ method: "cash", paidAt: date(3, 1), branchId }, [[withClass, 1_000n], [withClass2, 500n], [null, 300n], [withClass, 777n, true]]);
            await payment({ method: "paystack", paidAt: new Date(`${d(3, 2)}T15:30:00.000Z`) }, [[noClass, 4_000n]]);
            await payment({ method: "cash", paidAt: date(4, 30), branchId }, [[withClass, 2_200n]]);
            await payment({ method: "cash", paidAt: date(3, 1), status: "REVERSED" }, [[withClass, 9_999n]]);
        });
    });
    after(async () => { await r.w.cleanup(); });

    const year = () => ({ from: d(1, 1), to: d(12, 31) });
    const groups = async (groupBy: string, extra: object = {}) => {
        const x = await exec("expenseReportUseCase", { ...year(), groupBy, ...extra });
        return { expenses: x.expenses, totalKobo: x.totalKobo, groups: x.groups.map((g: any) => [g.key, g.label, g.totalKobo, g.lines, g.expenses]) };
    };
    const code = (id: string) => r.w.run(async () => { const a = await r.w.db().ledgerAccount.findUniqueOrThrow({ where: { id } }); return `${a.code} ${a.name}`; });

    it("expense report by account, supplier, month and term", async () => {
        const all = { expenses: 3, totalKobo: 607 };
        assert.deepEqual(await groups("account"), { ...all, groups: [[ids.expenseA, await code(ids.expenseA), 307, 3, 2], [ids.expenseB, await code(ids.expenseB), 300, 2, 2]] });
        assert.deepEqual(await groups("vendor"), { ...all, groups: [[ids.vendorId, "Paper Co", 357, 4, 2], ["NONE", "No supplier", 250, 1, 1]] });
        assert.deepEqual(await groups("month"), { ...all, groups: [[`${Y}-01`, `${Y}-01`, 350, 3, 1], [`${Y}-02`, `${Y}-02`, 257, 2, 2]] });
        assert.deepEqual(await groups("term"), { ...all, groups: [[ids.termId, "first", 350, 3, 1], ["NONE", "No term", 257, 2, 2]] });
    });

    it("expense report filters, and an empty range is zero with no groups", async () => {
        assert.deepEqual((await groups("account", { vendorId: ids.vendorId })).totalKobo, 357);
        assert.deepEqual((await groups("account", { termId: ids.termId })).totalKobo, 350);
        assert.deepEqual(await groups("account", { from: d(6, 1), to: d(6, 30) }), { expenses: 0, totalKobo: 0, groups: [] });
    });

    const lines = async (groupBy: string, extra: object = {}) => {
        const x = await exec("collectionsReportUseCase", { ...year(), groupBy, ...extra });
        return { payments: x.payments, totalKobo: x.totalKobo, creditKobo: x.creditKobo, lines: x.lines.map((l: any) => [l.label, l.count, l.totalKobo]) };
    };

    it("collections by method, day, month, campus and class", async () => {
        const all = { payments: 3, totalKobo: 8_000, creditKobo: 300 };
        const campus = await r.w.run(async () => (await r.w.db().branch.findUniqueOrThrow({ where: { id: ids.branchId } })).name);
        assert.deepEqual(await lines("method"), { ...all, lines: [["cash", 2, 4_000], ["paystack", 1, 4_000]] });      // tied totals: by key
        assert.deepEqual(await lines("day"), { ...all, lines: [[d(3, 1), 1, 1_800], [d(3, 2), 1, 4_000], [d(4, 30), 1, 2_200]] });
        assert.deepEqual(await lines("month"), { ...all, lines: [[`${Y}-03`, 2, 5_800], [`${Y}-04`, 1, 2_200]] });
        assert.deepEqual(await lines("branch"), { ...all, lines: [[campus, 2, 4_000], ["No campus", 1, 4_000]] });      // tied totals: a uuid key sorts before "none"
        assert.deepEqual(await lines("class"), { ...all, lines: [["No class", 1, 4_000], ["JSS 1", 2, 3_700], ["Kept as credit", 1, 300]] });
    });

    it("collections campus filter, and an empty range is zero with no lines", async () => {
        assert.deepEqual(await lines("method", { branchId: ids.branchId }), { payments: 2, totalKobo: 4_000, creditKobo: 300, lines: [["cash", 2, 4_000]] });
        assert.deepEqual(await lines("class", { from: d(6, 1), to: d(6, 30) }), { payments: 0, totalKobo: 0, creditKobo: 0, lines: [] });
    });
});
