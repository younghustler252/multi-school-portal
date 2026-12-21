/* R3.2 Part 1 final sign-off finding: the RUN-LEVEL payment record (paidOn, paidFromAccountId, paymentReference) must be true after a run is settled by hand or by hand AND transfers.

   Before: completing a run always wrote paidOn = today, paymentReference = "bank transfers" and an account taken only from successful transfers, even when the last or every payment
   was made by hand with its own date, account and reference. Now the fields describe the WHOLE settlement as recorded (payroll-settlement.ts):
     paidOn              the day the run became fully paid = the latest date of its payments (each payment keeps its own date on its journal)
     paidFromAccountId   the account when every payment used the same one, otherwise null
     paymentReference    all transfers: "bank transfers"; all by hand: the reference when there is exactly one, else "manual payments (see payslips)";
                         transfers and by hand: "bank transfers and manual payments (see payslips)"

   Real PostgreSQL and the real Express app; the only substitute is the transfer provider (deterministic contract fixture), as in salary-transfers-r32.db.test.ts. Each test asserts the
   persisted run row AND the API, the payslips, the payment journals (date, account, amount, person) and the audit trail. Runs only with TEST_DATABASE_URL (CI fails instead of skipping). */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { dbTestsEnabled, skipReason } from "../helpers/test-database";
import { buildFinanceWorld, FinanceWorld, Persona, HttpResult } from "../helpers/finance-http-world";
import { todayInFinanceZone } from "../../src/modules/ledger/domain/ledger.dates";
import { BANK_TRANSFERS, MANUAL_SEE_PAYSLIPS, MIXED_SEE_PAYSLIPS } from "../../src/modules/payroll/domain/payroll-settlement";

if (process.env.CI && !dbTestsEnabled) throw new Error("CI must provide TEST_DATABASE_URL: the run-settlement tests must not be skipped there");

describe("R3.2 final: run-level payment metadata is truthful after manual and mixed settlement (real PostgreSQL + real Express)", { skip: dbTestsEnabled ? false : skipReason }, () => {
    let w: FinanceWorld; let admin: Persona, creator: Persona, approver: Persona, payer: Persona, sender: Persona;
    let N1: { staffId: string }, N2: { staffId: string }, B1: { staffId: string };
    const Y = new Date().getUTCFullYear() - 1;
    const day = (m: number, d: number) => `${Y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    const j = (r: HttpResult) => r.body?.data; const code = (r: HttpResult) => r.body?.code;
    const ok = (r: HttpResult, status = 200) => { assert.equal(r.status, status, `expected ${status}, got ${r.status}: ${r.raw.slice(0, 400)}`); return r; };
    const sql = <T = any>(q: string, ...a: unknown[]) => w.run(async () => (await w.db().$queryRawUnsafe(q, ...a)) as T);
    const ENABLED = "finance.payroll_transfers_enabled";

    const openPeriod = (m: number) => w.run(() => w.db().financePeriod.upsert({ where: { name: `${Y}-${String(m).padStart(2, "0")}` }, update: {}, create: { name: `${Y}-${String(m).padStart(2, "0")}`, startDate: new Date(Date.UTC(Y, m - 1, 1)), endDate: new Date(Date.UTC(Y, m, 0)) } }));
    async function approvedRun(month: number): Promise<string> {
        await openPeriod(month);
        const id = j(ok(await w.request("POST", "/payroll/runs", { token: creator.token, body: { periodYear: Y, periodMonth: month, payDate: day(month, 28) } }), 201)).id;
        ok(await w.request("POST", `/payroll/runs/${id}/calculate`, { token: creator.token })); ok(await w.request("POST", `/payroll/runs/${id}/submit`, { token: creator.token }));
        ok(await w.request("POST", `/payroll/runs/${id}/approve`, { token: approver.token, body: {} }));
        return id;
    }
    const runOf = async (run: string) => j(ok(await w.request("GET", `/payroll/runs/${run}`, { token: admin.token })));
    const slipOf = async (run: string, staffId: string): Promise<{ id: string; netKobo: any }> => (await runOf(run)).payslips.find((p: any) => p.staff.id === staffId);
    const manual = (run: string, payslipIds: string[], o: { accountId?: string; reference: string; paidOn?: string }) =>
        w.request("POST", `/payroll/transfers/runs/${run}/manual-payments`, { token: payer.token, body: { payslipIds, accountId: o.accountId ?? w.accounts.cash, reference: o.reference, ...(o.paidOn && { paidOn: o.paidOn }) } });
    const wholeRunPay = (run: string, o: { accountId: string; reference?: string; paidOn?: string }) => w.request("POST", `/payroll/runs/${run}/pay`, { token: payer.token, body: o });
    const start = (run: string, from = w.accounts.cash) => w.request("POST", `/payroll/transfers/runs/${run}/start`, { token: sender.token, body: { fromAccountId: from } });
    const send = (run: string) => w.request("POST", `/payroll/transfers/runs/${run}/send`, { token: sender.token, body: {} });
    const retry = (id: string) => w.request("POST", `/payroll/transfers/${id}/retry`, { token: sender.token, body: {} });
    const transfersOf = async (run: string): Promise<any[]> => j(ok(await w.request("GET", `/payroll/transfers/runs/${run}`, { token: admin.token }))).transfers;
    const sign = (raw: string) => createHmac("sha512", process.env.PAYSTACK_SECRET_KEY ?? "sk_test_dummy").update(raw).digest("hex");
    const hook = (event: string, data: Record<string, unknown>) => {
        const raw = JSON.stringify({ event, data: { id: Math.floor(Math.random() * 1e12), status: event.split(".")[1], ...data } });
        return w.request("POST", "/webhooks/paystack", { rawBody: raw, host: "localhost", headers: { "x-paystack-signature": sign(raw) } });
    };
    /** The persisted run row, exactly as stored. */
    const row = async (run: string) => (await sql(`SELECT status::text AS status, to_char("paidOn", 'YYYY-MM-DD') AS "paidOn", "paidFromAccountId", "paymentReference", "paidById" FROM "PayrollRun" WHERE id = $1`, run))[0];
    /** The payment journals of one payslip: the manual journal (key = payslip) or the transfer's (key = transfer id). */
    const paymentJournals = (sourceId: string) => sql(
        `SELECT to_char(e."entryDate", 'YYYY-MM-DD') AS day, e.purpose, e."createdById" AS "by", l."ledgerAccountId" AS account, l."creditKobo"::text AS credit
           FROM "JournalEntry" e JOIN "JournalLine" l ON l."journalId" = e.id WHERE e."sourceType"::text = 'PAYROLL_PAYMENT' AND e."sourceId" = $1 AND l."creditKobo" > 0`, sourceId);
    const payslipRows = async (run: string) => Object.fromEntries((await sql(`SELECT "staffId", status::text AS status, "paymentReference" AS ref, "paidAt" FROM "Payslip" WHERE "runId" = $1`, run)).map((x: any) => [x.staffId, x]));
    const paidAudit = async (run: string): Promise<any[]> => (await import("../../src/infrastructure/database/prisma/prisma.client")).prisma.auditLog.findMany({ where: { action: "payroll.run.paid", entityId: run }, orderBy: { createdAt: "desc" } }) as any;
    const today = () => todayInFinanceZone(new Date());

    before(async () => {
        w = await buildFinanceWorld();
        admin = await w.addPersona({ label: "admin", grantsAll: true });
        creator = await w.addPersona({ label: "creator", permissions: ["payroll.runs.view", "payroll.runs.create"] });
        approver = await w.addPersona({ label: "approver", permissions: ["payroll.runs.view", "payroll.runs.approve"] });
        payer = await w.addPersona({ label: "payer", permissions: ["payroll.runs.view", "payroll.runs.pay"] });
        sender = await w.addPersona({ label: "sender", permissions: ["payroll.runs.view", "payroll.transfers.send"] });
        // phase 1 has ONLY people without bank details: every salary of those runs can only be paid by hand
        N1 = await w.addPaidStaff({ first: "NoBankA", basicKobo: 50_000n, bank: false }); N2 = await w.addPaidStaff({ first: "NoBankB", basicKobo: 60_000n, bank: false });
        await w.setSetting(ENABLED, true);
    });
    after(async () => { await w.cleanup(); });

    describe("a run paid entirely by hand (no transfer at all)", () => {
        it("one request, a payment date that is not today: the run records THAT date, the account and the reference that were used, not today and not 'bank transfers'", async () => {
            const run = await approvedRun(1); const paidOn = day(1, 20);
            const a = await slipOf(run, N1.staffId), b = await slipOf(run, N2.staffId);
            const r = j(ok(await manual(run, [a.id, b.id], { reference: "RCPT-100", paidOn }))); assert.equal(r.runStatus, "PAID");
            // the persisted run row
            assert.deepEqual(await row(run), { status: "PAID", paidOn, paidFromAccountId: w.accounts.cash, paymentReference: "RCPT-100", paidById: payer.userId });
            assert.notEqual(paidOn, today(), "the test really uses a date other than today");
            // the API says the same
            const api = await runOf(run); assert.deepEqual([api.status, api.paidOn, api.paidFromAccountId, api.paymentReference], ["PAID", paidOn, w.accounts.cash, "RCPT-100"]);
            // payslips: paid, each with the reference it was paid with
            const slips = await payslipRows(run);
            for (const id of [N1.staffId, N2.staffId]) { assert.equal(slips[id].status, "PAID"); assert.equal(slips[id].ref, "RCPT-100"); assert.ok(slips[id].paidAt); }
            // journals: one per payslip, dated the payment date, credited to the account, for the net pay, by the person who recorded it
            for (const p of [a, b]) {
                const jr = await paymentJournals(p.id); assert.equal(jr.length, 1);
                assert.deepEqual([jr[0].day, jr[0].purpose, jr[0].account, jr[0].credit, jr[0].by], [paidOn, "MANUAL", w.accounts.cash, String(p.netKobo), payer.userId]);
            }
            // audit: what was recorded at run level, and how it was settled
            const [au] = await paidAudit(run);
            assert.equal(au.newValue.via, "manual payments"); assert.equal(au.newValue.paidOn, paidOn); assert.equal(au.newValue.paymentReference, "RCPT-100"); assert.equal(au.newValue.paidFromAccountId, w.accounts.cash);
            assert.deepEqual([au.newValue.settlement.transfers, au.newValue.settlement.manual], [0, 2]);
        });

        it("two requests on different days with the SAME account and reference: the run keeps that account and reference and is dated the day it became fully paid", async () => {
            const run = await approvedRun(2);
            const a = await slipOf(run, N1.staffId), b = await slipOf(run, N2.staffId);
            ok(await manual(run, [a.id], { reference: "RCPT-200", paidOn: day(2, 10) })); assert.equal((await row(run)).status, "APPROVED", "waiting for the second salary");
            assert.deepEqual([(await row(run)).paidOn, (await row(run)).paymentReference], [null, null], "nothing run-level is recorded before the run is paid");
            ok(await manual(run, [b.id], { reference: "RCPT-200", paidOn: day(2, 18) }));
            assert.deepEqual(await row(run), { status: "PAID", paidOn: day(2, 18), paidFromAccountId: w.accounts.cash, paymentReference: "RCPT-200", paidById: payer.userId });
            assert.equal((await paymentJournals(a.id))[0].day, day(2, 10), "the first payment keeps its own earlier date on its journal"); assert.equal((await paymentJournals(b.id))[0].day, day(2, 18));
        });

        it("two requests with different accounts, references and dates: no single account is claimed, the reference says 'see payslips', and every payment keeps its own record", async () => {
            const run = await approvedRun(3);
            const a = await slipOf(run, N1.staffId), b = await slipOf(run, N2.staffId);
            ok(await manual(run, [a.id], { reference: "VCH-A", paidOn: day(3, 5), accountId: w.accounts.cash }));
            ok(await manual(run, [b.id], { reference: "SLIP-B", paidOn: day(3, 12), accountId: w.accounts.bank }));
            assert.deepEqual(await row(run), { status: "PAID", paidOn: day(3, 12), paidFromAccountId: null, paymentReference: MANUAL_SEE_PAYSLIPS, paidById: payer.userId });
            assert.equal(MANUAL_SEE_PAYSLIPS, "manual payments (see payslips)");
            const slips = await payslipRows(run); assert.equal(slips[N1.staffId].ref, "VCH-A"); assert.equal(slips[N2.staffId].ref, "SLIP-B");
            const ja = (await paymentJournals(a.id))[0], jb = (await paymentJournals(b.id))[0];
            assert.deepEqual([ja.day, ja.account], [day(3, 5), w.accounts.cash]); assert.deepEqual([jb.day, jb.account], [day(3, 12), w.accounts.bank]);
            const [au] = await paidAudit(run);
            assert.deepEqual(au.newValue.settlement.accountIds.sort(), [w.accounts.cash, w.accounts.bank].sort()); assert.deepEqual(au.newValue.settlement.dates, [day(3, 5), day(3, 12)]);
            assert.deepEqual([...au.newValue.settlement.references].sort(), ["SLIP-B", "VCH-A"]);
        });
    });

    describe("paying the whole run after some payslips were already paid by hand (same completion rule)", () => {
        it("one payslip by hand (cash), then the rest by 'pay run' (bank, another date and reference): the run does not claim the last batch's account or reference for everyone", async () => {
            const run = await approvedRun(4);
            const a = await slipOf(run, N1.staffId);
            ok(await manual(run, [a.id], { reference: "VCH-1", paidOn: day(4, 6), accountId: w.accounts.cash }));
            ok(await wholeRunPay(run, { accountId: w.accounts.bank, reference: "BULK-9", paidOn: day(4, 9) }));
            assert.deepEqual(await row(run), { status: "PAID", paidOn: day(4, 9), paidFromAccountId: null, paymentReference: MANUAL_SEE_PAYSLIPS, paidById: payer.userId });
            const slips = await payslipRows(run); assert.equal(slips[N1.staffId].ref, "VCH-1"); assert.equal(slips[N2.staffId].ref, "BULK-9");
        });

        it("control: 'pay run' with nothing paid by hand before records exactly what was entered (unchanged behaviour)", async () => {
            const run = await approvedRun(5);
            ok(await wholeRunPay(run, { accountId: w.accounts.bank, reference: "BULK-1", paidOn: day(5, 14) }));
            assert.deepEqual(await row(run), { status: "PAID", paidOn: day(5, 14), paidFromAccountId: w.accounts.bank, paymentReference: "BULK-1", paidById: payer.userId });
            const [au] = await paidAudit(run); assert.equal(au.newValue.runPaymentReference, "BULK-1");
        });
    });

    describe("a run settled by bank transfers AND by hand (a person with bank details, and two without)", () => {
        before(async () => { B1 = await w.addPaidStaff({ first: "Banked", basicKobo: 100_000n }); w.provider.reset(); });
        const settleTransfers = async (run: string, from = w.accounts.cash) => {
            const s = j(ok(await start(run, from), 201)); assert.equal(s.started, 1, "only the person with bank details gets a transfer"); ok(await send(run));
            const t = (await transfersOf(run)).find(x => x.staffId === B1.staffId); ok(await hook("transfer.success", { reference: t.reference })); return t;
        };

        it("by hand completes the run (transfer confirmed first, same account): reference says both, not 'bank transfers'; the date is the latest payment; the account is the one used for all", async () => {
            const run = await approvedRun(6); const n1 = await slipOf(run, N1.staffId), n2 = await slipOf(run, N2.staffId);
            const t = await settleTransfers(run); assert.equal((await row(run)).status, "APPROVED", "two salaries are still unpaid");
            ok(await manual(run, [n1.id, n2.id], { reference: "RCPT-M1", paidOn: day(6, 10) }));
            assert.deepEqual(await row(run), { status: "PAID", paidOn: today(), paidFromAccountId: w.accounts.cash, paymentReference: MIXED_SEE_PAYSLIPS, paidById: payer.userId });
            assert.equal(MIXED_SEE_PAYSLIPS, "bank transfers and manual payments (see payslips)"); assert.notEqual((await row(run)).paymentReference, BANK_TRANSFERS);
            const slips = await payslipRows(run); assert.equal(slips[B1.staffId].ref, BANK_TRANSFERS); assert.equal(slips[N1.staffId].ref, "RCPT-M1"); assert.equal(slips[N2.staffId].ref, "RCPT-M1");
            assert.ok(Object.values(slips).every((s: any) => s.status === "PAID"));
            const jt = (await paymentJournals(t.id))[0]; assert.deepEqual([jt.day, jt.purpose, jt.account], [today(), "TRANSFER", w.accounts.cash]);
            const jm = (await paymentJournals(n1.id))[0]; assert.deepEqual([jm.day, jm.purpose, jm.account], [day(6, 10), "MANUAL", w.accounts.cash]);
            const [au] = await paidAudit(run); assert.equal(au.newValue.via, "bank transfers and manual payments"); assert.equal(au.newValue.confirmationSource, "manual"); assert.deepEqual([au.newValue.settlement.transfers, au.newValue.settlement.manual], [1, 2]);
        });

        it("the transfer's confirmation completes the run (hand payments first, from another account): no single account is named, the reference says both, and the actor is the provider (none)", async () => {
            const run = await approvedRun(7); const n1 = await slipOf(run, N1.staffId), n2 = await slipOf(run, N2.staffId);
            ok(await manual(run, [n1.id, n2.id], { reference: "RCPT-M2", paidOn: day(7, 8), accountId: w.accounts.bank })); assert.equal((await row(run)).status, "APPROVED", "the banked person is still unpaid");
            await settleTransfers(run, w.accounts.cash);
            assert.deepEqual(await row(run), { status: "PAID", paidOn: today(), paidFromAccountId: null, paymentReference: MIXED_SEE_PAYSLIPS, paidById: null });
            const slips = await payslipRows(run); assert.equal(slips[B1.staffId].ref, BANK_TRANSFERS); assert.equal(slips[N1.staffId].ref, "RCPT-M2");
            assert.equal((await paymentJournals(n1.id))[0].account, w.accounts.bank);
            const [au] = await paidAudit(run); assert.equal(au.newValue.confirmationSource, "webhook"); assert.deepEqual(au.newValue.settlement.accountIds.sort(), [w.accounts.cash, w.accounts.bank].sort());
        });

        it("a returned transfer still reopens a mixed run (only its own payslip goes back to waiting, the hand payments stay), and paying it again restores the same truthful record", async () => {
            const run = (await sql(`SELECT id FROM "PayrollRun" WHERE "periodYear" = $1 AND "periodMonth" = 7 AND status::text = 'PAID'`, Y))[0].id as string;
            const t = (await transfersOf(run)).find(x => x.staffId === B1.staffId);
            ok(await hook("transfer.reversed", { reference: t.reference, reason: "Returned by the bank" }));
            assert.deepEqual(await row(run), { status: "APPROVED", paidOn: null, paidFromAccountId: null, paymentReference: null, paidById: null });
            const slips = await payslipRows(run); assert.equal(slips[B1.staffId].status, "FINAL"); assert.equal(slips[N1.staffId].status, "PAID"); assert.equal(slips[N1.staffId].ref, "RCPT-M2");
            const re = j(ok(await retry(t.id), 201)); ok(await send(run)); ok(await hook("transfer.success", { reference: re.reference }));
            assert.deepEqual(await row(run), { status: "PAID", paidOn: today(), paidFromAccountId: null, paymentReference: MIXED_SEE_PAYSLIPS, paidById: null });
            assert.equal(code(await manual(run, [(await slipOf(run, N1.staffId)).id], { reference: "again" })), "RUN_NOT_APPROVED");
        });
    });
});
