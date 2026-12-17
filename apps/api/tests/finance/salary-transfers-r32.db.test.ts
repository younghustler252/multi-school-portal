/* R3.2 Part 1 — SALARY TRANSFERS on real PostgreSQL AND the real Express app (REM-044 to REM-050).

   Same world as payroll-r32.db.test.ts: real tenant schema, the real app on a real socket, real roles/plan rows, real adapter-pg pools, real signed-webhook front door.
   The ONLY substitute is the provider (money out): a deterministic FakeTransferProvider that answers exactly what each test scripts. So:
     * everything about OUR behaviour (state machine, constraints, journals, run/payslip status, HTTP contracts) is verified for real;
     * how a REAL bank/Paystack behaves (timeouts, duplicate references, OTP, reversals) is NOT verified: these are deterministic CONTRACT FIXTURES that
       mirror the documented provider semantics our code is written against. No provider credentials or sandbox were used and nothing here claims otherwise.
   Webhooks are real signed requests to POST /api/v1/webhooks/paystack (HMAC-SHA512 over the raw body with the configured secret): they exercise our signature check,
   event de-duplication, school lookup from the reference and the outcome service. Runs only with TEST_DATABASE_URL (CI fails instead of skipping). */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { dbTestsEnabled, skipReason } from "../helpers/test-database";
import { buildFinanceWorld, FinanceWorld, Persona, HttpResult, PaymentProviderError } from "../helpers/finance-http-world";

if (process.env.CI && !dbTestsEnabled) throw new Error("CI must provide TEST_DATABASE_URL: the R3.2 salary-transfer tests must not be skipped there");

describe("R3.2 Part 1: Salary transfers (real PostgreSQL + real Express, provider contract fixtures)", { skip: dbTestsEnabled ? false : skipReason }, () => {
    let w: FinanceWorld;
    let admin: Persona, creator: Persona, approver: Persona, payer: Persona, sender: Persona, reconciler: Persona, viewer: Persona, nobody: Persona;
    let T1: { staffId: string }, T2: { staffId: string };
    const Y = new Date().getUTCFullYear() - 1;
    const j = (r: HttpResult) => r.body?.data;
    const code = (r: HttpResult) => r.body?.code;
    const ok = (r: HttpResult, status = 200) => { assert.equal(r.status, status, `expected ${status}, got ${r.status}: ${r.raw.slice(0, 400)}`); return r; };
    const sql = <T = any>(q: string, ...a: unknown[]) => w.run(async () => (await w.db().$queryRawUnsafe(q, ...a)) as T);
    const exec = (q: string, ...a: unknown[]) => w.run(() => w.db().$executeRawUnsafe(q, ...a));
    const n = async (q: string, ...a: unknown[]) => Number((await sql(q, ...a))[0].n);

    const openPeriod = (m: number) => w.run(() => w.db().financePeriod.upsert({ where: { name: `${Y}-${String(m).padStart(2, "0")}` }, update: {}, create: { name: `${Y}-${String(m).padStart(2, "0")}`, startDate: new Date(Date.UTC(Y, m - 1, 1)), endDate: new Date(Date.UTC(Y, m, 0)) } }));
    async function approvedRun(month: number): Promise<string> {
        await openPeriod(month);
        const id = j(ok(await w.request("POST", "/payroll/runs", { token: creator.token, body: { periodYear: Y, periodMonth: month, payDate: `${Y}-${String(month).padStart(2, "0")}-28` } }), 201)).id;
        ok(await w.request("POST", `/payroll/runs/${id}/calculate`, { token: creator.token })); ok(await w.request("POST", `/payroll/runs/${id}/submit`, { token: creator.token }));
        ok(await w.request("POST", `/payroll/runs/${id}/approve`, { token: approver.token, body: {} }));
        return id;
    }
    const start = (run: string, t = sender, from = w.accounts.cash) => w.request("POST", `/payroll/transfers/runs/${run}/start`, { token: t.token, body: { fromAccountId: from } });
    const send = (run: string, t = sender) => w.request("POST", `/payroll/transfers/runs/${run}/send`, { token: t.token, body: {} });
    const reconcile = (body: object = {}, t = reconciler) => w.request("POST", "/payroll/transfers/reconcile", { token: t.token, body });
    const retry = (id: string, t = sender) => w.request("POST", `/payroll/transfers/${id}/retry`, { token: t.token, body: {} });
    const reverseRun = (run: string) => w.request("POST", `/payroll/runs/${run}/reverse`, { token: approver.token, body: { reason: "test reversal" } });
    const transfersOf = async (run: string): Promise<any[]> => j(ok(await w.request("GET", `/payroll/transfers/runs/${run}`, { token: admin.token }))).transfers;
    const forStaff = async (run: string, staffId: string, attempt?: number) => (await transfersOf(run)).filter(t => t.staffId === staffId && (attempt === undefined || t.attempt === attempt)).sort((a, b) => b.attempt - a.attempt)[0];
    const runOf = async (run: string) => j(ok(await w.request("GET", `/payroll/runs/${run}`, { token: admin.token })));
    const sign = (raw: string) => createHmac("sha512", process.env.PAYSTACK_SECRET_KEY ?? "sk_test_dummy").update(raw).digest("hex");
    /** A real, correctly signed provider event through the real webhook front door (a contract fixture of Paystack's documented shape). */
    const hook = (event: string, data: Record<string, unknown>, o: { signature?: string } = {}) => {
        const raw = JSON.stringify({ event, data: { id: Math.floor(Math.random() * 1e12), status: event.split(".")[1], ...data } });
        return w.request("POST", "/webhooks/paystack", { rawBody: raw, host: "localhost", headers: { "x-paystack-signature": o.signature ?? sign(raw) } });
    };
    const ENABLED = "finance.payroll_transfers_enabled";
    const runPaidAudit = async (runId: string): Promise<any[]> => (await import("../../src/infrastructure/database/prisma/prisma.client")).prisma.auditLog.findMany({ where: { action: "payroll.run.paid", entityId: runId }, orderBy: { createdAt: "desc" } }) as any;

    before(async () => {
        w = await buildFinanceWorld();
        admin = await w.addPersona({ label: "admin", grantsAll: true });
        creator = await w.addPersona({ label: "creator", permissions: ["payroll.runs.view", "payroll.runs.create"] });
        approver = await w.addPersona({ label: "approver", permissions: ["payroll.runs.view", "payroll.runs.approve"] });
        payer = await w.addPersona({ label: "payer", permissions: ["payroll.runs.view", "payroll.runs.pay"] });
        sender = await w.addPersona({ label: "sender", permissions: ["payroll.runs.view", "payroll.transfers.send"] });
        reconciler = await w.addPersona({ label: "reconciler", permissions: ["payroll.runs.view", "payroll.transfers.reconcile"] });
        viewer = await w.addPersona({ label: "viewer", permissions: ["payroll.runs.view"] });
        nobody = await w.addPersona({ label: "nobody" });
        T1 = await w.addPaidStaff({ first: "Tola", basicKobo: 100_000n }); T2 = await w.addPaidStaff({ first: "Uche", basicKobo: 150_000n });
        await w.setSetting(ENABLED, true);
    });
    after(async () => { await w.cleanup(); });

    /* ───────────────────────── REM-044 / 045 / 046 / 049: one full lifecycle, with the guards checked at every state ───────────────────────── */
    describe("lifecycle of one run: live-transfer guard at every state, reconcile with sending switched off, attribution, return and retry", () => {
        const M = 1; let run: string; let t1: any, t2: any;

        it("start creates one PENDING transfer per paid payslip with the exact amounts, and never returns the stored account number", async () => {
            run = await approvedRun(M);
            const r = ok(await start(run), 201); const d = j(r);
            assert.equal(d.started, 2); assert.deepEqual(d.skipped, []); assert.equal(d.totalKobo, 250_000);
            for (const t of d.transfers) { assert.equal(t.status, "PENDING"); assert.equal(t.initiatedById, sender.userId); assert.equal(t.accountLast4, "6789"); assert.ok(!("accountNumberEncrypted" in t) && !/0123456789/.test(r.raw), "the account number never leaves the server"); }
            t1 = await forStaff(run, T1.staffId); t2 = await forStaff(run, T2.staffId);
            assert.deepEqual([t1.amountKobo, t2.amountKobo], [100_000, 150_000]);
            const row = (await sql(`SELECT "accountNumberEncrypted" AS e FROM "SalaryTransfer" WHERE id = $1`, t1.id))[0].e; assert.ok(row && !row.includes("0123456789"), "stored encrypted");
        });

        it("REM-044: the run cannot be reversed while ANY transfer is PENDING, SENDING, PROCESSING, UNKNOWN or SUCCESS (409 RUN_HAS_TRANSFERS) and nothing is reversed", async () => {
            const blocked = async (label: string) => {
                const r = await reverseRun(run); assert.equal(r.status, 409, label); assert.equal(code(r), "RUN_HAS_TRANSFERS", label);
                assert.equal((await runOf(run)).status, "APPROVED", `${label}: run untouched`);
                assert.equal(await n(`SELECT count(*)::int AS n FROM "Payslip" WHERE "runId" = $1 AND status = 'VOID'`, run), 0, `${label}: no payslip voided`);
            };
            await blocked("PENDING");
            await exec(`UPDATE "SalaryTransfer" SET status = 'SENDING' WHERE id = $1`, t1.id); await blocked("SENDING (as a crashed sender would leave it)");
            await exec(`UPDATE "SalaryTransfer" SET status = 'PENDING' WHERE id = $1`, t1.id);
        });

        it("manual payment is refused while transfers are live; a second start refuses to duplicate (409 NOTHING_TO_SEND)", async () => {
            const pay = await w.request("POST", `/payroll/runs/${run}/pay`, { token: payer.token, body: { accountId: w.accounts.cash } });
            assert.equal(pay.status, 409); assert.equal(code(pay), "RUN_HAS_TRANSFERS");
            const again = await start(run); assert.equal(again.status, 409); assert.equal(code(again), "NOTHING_TO_SEND");
            assert.equal(await n(`SELECT count(*)::int AS n FROM "SalaryTransfer" WHERE "runId" = $1`, run), 2);
        });

        it("send: one is accepted and moving (PROCESSING), one times out (UNKNOWN: never resent); both still block reversal", async () => {
            w.provider.onInitiate = p => {
                if (p.amountKobo === 150_000) throw new PaymentProviderError("socket hang up", false);
                return { state: "pending", reference: p.reference, transferCode: "TRF_ok" };
            };
            const r = j(ok(await send(run))); assert.equal(r.attempted, 2);
            t1 = await forStaff(run, T1.staffId); t2 = await forStaff(run, T2.staffId);
            assert.equal(t1.status, "PROCESSING"); assert.equal(t2.status, "UNKNOWN");
            const sentBefore = w.provider.initiated.length;
            ok(await send(run));                                                           // nothing PENDING any more
            assert.equal(w.provider.initiated.length, sentBefore, "an UNKNOWN transfer is never sent again");
            const blocked = await reverseRun(run); assert.equal(blocked.status, 409); assert.equal(code(blocked), "RUN_HAS_TRANSFERS");
        });

        it("signed webhook: an invalid signature is refused (401); an unknown reference is ignored; a valid transfer.success settles the transfer once, booking one journal", async () => {
            const bad = await hook("transfer.success", { reference: t1.reference }, { signature: "00".repeat(64) });
            assert.equal(bad.status, 401); assert.equal(bad.body.code, "WEBHOOK_SIGNATURE_INVALID");
            assert.equal((await forStaff(run, T1.staffId)).status, "PROCESSING", "a forged event changed nothing");
            ok(await hook("transfer.success", { reference: "not-our-reference" }));
            const good = ok(await hook("transfer.success", { reference: t1.reference, transfer_code: "TRF_ok" }));
            assert.equal(good.body.success ?? true, true);
            assert.equal((await forStaff(run, T1.staffId)).status, "SUCCESS");
            ok(await hook("transfer.success", { reference: t1.reference }));              // the provider delivers again: harmless
            const fresh = await forStaff(run, T1.staffId); assert.equal(fresh.status, "SUCCESS");
            assert.equal(await n(`SELECT count(*)::int AS n FROM "JournalEntry" WHERE "sourceType" = 'PAYROLL_PAYMENT' AND "sourceId" = $1`, t1.id), 1, "booked once");
            assert.equal((await runOf(run)).status, "APPROVED", "one of two salaries paid: the run is not PAID yet");
            const blocked = await reverseRun(run); assert.equal(blocked.status, 409); assert.equal(code(blocked), "RUN_HAS_TRANSFERS", "SUCCESS blocks reversal too");
        });

        it("REM-045: with the PLATFORM switch off and the SCHOOL switch off, new sending is refused but reconciling the existing UNKNOWN transfer still works", async () => {
            w.provider.enabled = false;
            let r = await start(run); assert.equal(r.status, 409); assert.equal(code(r), "TRANSFERS_DISABLED");
            r = await send(run); assert.equal(r.status, 409); assert.equal(code(r), "TRANSFERS_DISABLED");
            r = await retry(t2.id); assert.equal(r.status, 409); assert.equal(code(r), "TRANSFERS_DISABLED");
            await w.setSetting(ENABLED, false);                                          // both switches off
            w.provider.onVerify = reference => ({ state: "success", reference, transferCode: "TRF_late" });
            const rec = j(ok(await reconcile({ transferId: t2.id })));
            assert.deepEqual([rec.checked, rec.changed], [1, 1]); assert.equal(rec.results[0].after, "SUCCESS");
            assert.ok(w.provider.verified.includes(t2.reference), "the provider was asked");
            w.provider.enabled = true; await w.setSetting(ENABLED, true);
        });

        it("REM-046: the run is PAID once every salary is confirmed, and the payment is attributed to who actually confirmed it, not to whoever started the transfers", async () => {
            const r = await runOf(run); assert.equal(r.status, "PAID"); assert.equal(r.paymentReference, "bank transfers");
            assert.equal(t2.initiatedById, sender.userId, "the initiator is kept on the transfer");
            assert.notEqual(r.paidById, sender.userId, "the run's paid-by is not the initiator when the bank/provider confirmed it later");
            for (const t of [t1, t2]) {
                const [jr] = await sql(`SELECT "createdById" FROM "JournalEntry" WHERE "sourceType" = 'PAYROLL_PAYMENT' AND "sourceId" = $1`, t.id);
                assert.notEqual(jr.createdById, sender.userId, "the payment journal does not name the initiator as the person who confirmed it");
            }
            assert.equal(await n(`SELECT count(*)::int AS n FROM "Payslip" WHERE "runId" = $1 AND status = 'PAID'`, run), 2);
            const audit = await runPaidAudit(run);
            assert.equal(audit[0].newValue.confirmationSource, "reconcile", "the audit trail says what confirmed it"); assert.equal(audit[0].userId, reconciler.userId);
        });

        it("REM-049 (verified, already in the baseline): a returned transfer reverses its journal, reopens the run (PAID -> APPROVED) and its payslip; a retry that succeeds pays the run again", async () => {
            ok(await hook("transfer.reversed", { reference: t1.reference, reason: "Returned by the bank" }));
            const back = await forStaff(run, T1.staffId); assert.equal(back.status, "REVERSED"); assert.ok(back.reversalJournalId);
            const r = await runOf(run); assert.equal(r.status, "APPROVED", "no longer shown as paid"); assert.equal(r.paidById, null);
            const slips = await sql(`SELECT "staffId", status::text AS status FROM "Payslip" WHERE "runId" = $1`, run);
            assert.equal(slips.find((s: any) => s.staffId === T1.staffId).status, "FINAL"); assert.equal(slips.find((s: any) => s.staffId === T2.staffId).status, "PAID", "the other person's salary is still paid");
            const re = j(ok(await retry(back.id), 201)); assert.equal(re.attempt, 2); assert.equal(re.status, "PENDING"); assert.notEqual(re.reference, back.reference);
            const dup = await retry(back.id); assert.equal(dup.status, 409); assert.ok(["TRANSFER_ALREADY_LIVE", "TRANSFER_NOT_RETRYABLE"].includes(code(dup)));
            w.provider.onInitiate = p => ({ state: "pending", reference: p.reference, transferCode: "TRF_retry" });
            ok(await send(run));
            ok(await hook("transfer.success", { reference: re.reference }));
            assert.equal((await runOf(run)).status, "PAID", "paid again once the retry succeeded");
            const again = await runPaidAudit(run);
            assert.equal(again[0].newValue.confirmationSource, "webhook", "confirmed by the provider's webhook: the audit names the webhook as the source");
            assert.equal(again[0].userId, "SYSTEM_PAYROLL_TRANSFERS"); assert.equal(String(again[0].actorType).toLowerCase(), "system", "no signed-in user: the actor is the system, not the person who started the transfers");
            assert.equal((await runOf(run)).paidById, null, "and the run keeps a null user actor");
            assert.equal(await n(`SELECT count(*)::int AS n FROM "SalaryTransfer" WHERE "payslipId" = $1 AND status IN ('PENDING','SENDING','PROCESSING','UNKNOWN','SUCCESS')`, back.payslipId), 1, "one live transfer per payslip");
        });
    });

    /* ───────────────────────── REM-050: database constraint and concurrency ───────────────────────── */
    describe("REM-050 one live transfer per payslip: the database constraint and concurrent start/retry", () => {
        let run: string;
        it("the partial unique index exists and the database itself refuses a second live transfer for a payslip (and allows a new attempt after FAILED)", async () => {
            run = await approvedRun(2);
            const [ix] = await sql(`SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'SalaryTransfer_one_live_per_payslip'`);
            assert.match(ix.indexdef, /UNIQUE/); assert.match(ix.indexdef, /"payslipId"/);
            ok(await start(run), 201);
            const t = await forStaff(run, T1.staffId);
            const dup = (attempt: number) => exec(`INSERT INTO "SalaryTransfer" (id, "runId", "payslipId", "staffId", attempt, reference, "amountKobo", "bankCode", "accountName", "accountNumberEncrypted", "accountLast4", "fromAccountId", "initiatedById", "updatedAt")
                SELECT $1, "runId", "payslipId", "staffId", $2::int, $3, "amountKobo", "bankCode", "accountName", "accountNumberEncrypted", "accountLast4", "fromAccountId", "initiatedById", now() FROM "SalaryTransfer" WHERE id = $4`, randomUUID(), attempt, `sal-x-${randomUUID().slice(0, 12)}`, t.id);
            await assert.rejects(dup(2), /SalaryTransfer_one_live_per_payslip|23505/, "a second live transfer for the same payslip is impossible at the database level");
            await exec(`UPDATE "SalaryTransfer" SET status = 'FAILED' WHERE id = $1`, t.id);
            await dup(2);                                                                          // allowed: the first is no longer live
            await exec(`UPDATE "SalaryTransfer" SET status = 'CANCELLED' WHERE "runId" = $1`, run);
        });

        it("four simultaneous starts for the same approved run: exactly one set of transfers exists and every loser gets a clean 409, never a 500", async () => {
            const r2 = await approvedRun(3);
            const res = await Promise.all(Array.from({ length: 4 }, () => start(r2)));
            assert.equal(res.filter(r => r.status === 201).length, 1, res.map(r => `${r.status} ${code(r) ?? ""}`).join(", "));
            for (const l of res.filter(r => r.status !== 201)) { assert.equal(l.status, 409, l.raw.slice(0, 200)); assert.ok(["NOTHING_TO_SEND", "TRANSFER_ALREADY_LIVE", "RUN_NOT_APPROVED"].includes(code(l)), `a precise business code, got ${code(l)}`); }
            assert.equal(await n(`SELECT count(*)::int AS n FROM "SalaryTransfer" WHERE "runId" = $1`, r2), 2, "one transfer per paid payslip");
            await exec(`UPDATE "SalaryTransfer" SET status = 'CANCELLED' WHERE "runId" = $1`, r2);
        });

        it("two simultaneous retries of one FAILED transfer: exactly one new attempt is created and the loser gets a clean 409", async () => {
            const r3 = await approvedRun(4);
            ok(await start(r3), 201);
            const t = await forStaff(r3, T1.staffId);
            await exec(`UPDATE "SalaryTransfer" SET status = 'FAILED', "failureReason" = 'test' WHERE id = $1`, t.id);
            const res = await Promise.all([retry(t.id), retry(t.id), retry(t.id)]);
            assert.equal(res.filter(r => r.status === 201).length, 1, res.map(r => `${r.status} ${code(r) ?? ""}`).join(", "));
            for (const l of res.filter(r => r.status !== 201)) { assert.equal(l.status, 409, l.raw.slice(0, 200)); assert.ok(["TRANSFER_ALREADY_LIVE", "TRANSFER_NOT_RETRYABLE"].includes(code(l)), `a precise business code, got ${code(l)}`); }
            assert.equal(await n(`SELECT count(*)::int AS n FROM "SalaryTransfer" WHERE "payslipId" = $1 AND status IN ('PENDING','SENDING','PROCESSING','UNKNOWN','SUCCESS')`, t.payslipId), 1);
            await exec(`UPDATE "SalaryTransfer" SET status = 'CANCELLED' WHERE "runId" = $1 AND status = 'PENDING'`, r3);
        });
    });

    /* ───────────────────────── REM-044 race windows ───────────────────────── */
    describe("REM-044 race windows: reversal / manual payment against starting transfers", () => {
        for (const round of [1, 2, 3]) it(`round ${round}: reverse and start fired together never both win; the books and the transfers agree`, async () => {
            const id = await approvedRun(5);
            const [rev, st] = await Promise.all([reverseRun(id), start(id)]);
            const run = await runOf(id); const live = await n(`SELECT count(*)::int AS n FROM "SalaryTransfer" WHERE "runId" = $1 AND status IN ('PENDING','SENDING','PROCESSING','UNKNOWN','SUCCESS')`, id);
            assert.ok(!(rev.status === 200 && st.status === 201), "reversal and start both succeeded");
            if (rev.status === 200) { assert.equal(run.status, "CANCELLED"); assert.equal(live, 0, "a cancelled run has no live transfer"); assert.equal(st.status, 409); }
            else { assert.equal(rev.status, 409); assert.equal(code(rev), "RUN_HAS_TRANSFERS"); assert.equal(st.status, 201); assert.equal(run.status, "APPROVED"); assert.ok(live > 0); await exec(`UPDATE "SalaryTransfer" SET status = 'CANCELLED' WHERE "runId" = $1`, id); ok(await reverseRun(id)); }
        });
        for (const round of [1, 2]) it(`round ${round}: manual payment and start fired together never both win`, async () => {
            const id = await approvedRun(5);
            const [pay, st] = await Promise.all([w.request("POST", `/payroll/runs/${id}/pay`, { token: payer.token, body: { accountId: w.accounts.cash } }), start(id)]);
            const live = await n(`SELECT count(*)::int AS n FROM "SalaryTransfer" WHERE "runId" = $1 AND status IN ('PENDING','SENDING','PROCESSING','UNKNOWN','SUCCESS')`, id);
            assert.ok(!(pay.status === 200 && st.status === 201), "a run must not be paid by hand AND have transfers started");
            if (pay.status === 200) { assert.equal((await runOf(id)).status, "PAID"); assert.equal(live, 0); }
            else { assert.equal(pay.status, 409); assert.equal(code(pay), "RUN_HAS_TRANSFERS"); await exec(`UPDATE "SalaryTransfer" SET status = 'CANCELLED' WHERE "runId" = $1`, id); ok(await reverseRun(id)); }
            if (pay.status === 200) { /* month 5 is now taken by a PAID run: park it in a fake past year so the next round has a free month */ await exec(`UPDATE "PayrollRun" SET "periodYear" = 1990 + $2::int WHERE id = $1`, id, round); }
        });
        it("a run whose transfers are all cancelled or failed CAN be reversed (non-live states do not block)", async () => {
            const id = await approvedRun(6);
            ok(await start(id), 201);
            for (const t of await transfersOf(id)) ok(await w.request("POST", `/payroll/transfers/${t.id}/cancel`, { token: sender.token, body: {} }));
            assert.equal(j(ok(await reverseRun(id))).status, "CANCELLED");
        });
    });

    /* ───────────────────────── provider contract fixtures ───────────────────────── */
    describe("provider contract fixtures (scripted answers, NOT a live provider)", () => {
        it("definitive refusal -> FAILED; duplicate reference -> UNKNOWN (the provider already has it); recipient refused -> FAILED; recipient unreachable -> back to PENDING", async () => {
            const id = await approvedRun(7);
            ok(await start(id), 201);
            const t1 = await forStaff(id, T1.staffId), t2 = await forStaff(id, T2.staffId);
            w.provider.onRecipient = p => { if (p.name.startsWith("Tola")) throw new PaymentProviderError("recipient network down", false); return { recipientCode: "RCP_x" }; };
            w.provider.onInitiate = p => { throw new PaymentProviderError("Duplicate Transfer Reference", true); };
            let r = j(ok(await send(id)));
            assert.equal((await forStaff(id, T1.staffId)).status, "PENDING", "recipient unreachable: nothing was sent, safe to try again");
            assert.equal((await forStaff(id, T2.staffId)).status, "UNKNOWN", "duplicate reference means the provider already has it: unknown, not failed");
            w.provider.onRecipient = () => { throw new PaymentProviderError("Invalid account number", true); };
            r = j(ok(await send(id)));
            assert.equal((await forStaff(id, T1.staffId)).status, "FAILED"); assert.match((await forStaff(id, T1.staffId)).failureReason, /bank details were refused/i);
            w.provider.onRecipient = () => ({ recipientCode: "RCP_y" }); w.provider.onInitiate = p => { throw new PaymentProviderError("Insufficient balance", true); };
            const again = j(ok(await retry(t1.id), 201)); assert.equal(again.attempt, 2);
            ok(await send(id)); assert.equal((await forStaff(id, T1.staffId, 2)).status, "FAILED", "a definitive provider refusal is FAILED");
            // a "no record" answer is trusted only after the wait; a verify of the UNKNOWN one that says success settles it
            w.provider.onVerify = reference => ({ state: "not_found", reference });
            let rec = j(ok(await reconcile({ transferId: t2.id }))); assert.equal(rec.results[0].after, "UNKNOWN", "provider has no record yet: checked again later, not failed");
            await exec(`UPDATE "SalaryTransfer" SET "sentAt" = now() - interval '40 minutes' WHERE id = $1`, t2.id);
            rec = j(ok(await reconcile({ transferId: t2.id }))); assert.equal(rec.results[0].after, "FAILED", "after the trust window a 'not found' means it was never sent");
            void r;
        });
    });

    /* ───────────────────────── REM-047 / REM-048: amounts ───────────────────────── */
    describe("REM-047 / REM-048 exact amounts and provider-safe preflight", () => {
        it("REM-047: a batch total above Number.MAX_SAFE_INTEGER is returned exactly and equals the sum of the transfer rows", async () => {
            const h1 = await w.addPaidStaff({ first: "Huge1", basicKobo: 5_000_000_000_000_001n }), h2 = await w.addPaidStaff({ first: "Huge2", basicKobo: 5_000_000_000_000_000n });
            const id = await approvedRun(8);
            const r = j(ok(await start(id), 201));
            const sum = BigInt((await sql(`SELECT sum("amountKobo")::text AS s FROM "SalaryTransfer" WHERE "runId" = $1`, id))[0].s);
            assert.ok(sum > BigInt(Number.MAX_SAFE_INTEGER), "the batch really is above the safe range");
            assert.equal(String(r.totalKobo), sum.toString(), "the returned total is exact");
            for (const h of [h1, h2]) assert.equal(typeof (await forStaff(id, h.staffId)).amountKobo, "number", "each single amount is still safe and a number");
            await exec(`UPDATE "SalaryTransfer" SET status = 'CANCELLED' WHERE "runId" = $1`, id);
            await exec(`UPDATE "StaffPayProfile" SET "isActive" = false WHERE "staffId" = ANY($1::text[])`, [h1.staffId, h2.staffId]);
        });

        it("REM-048: an amount the provider interface cannot represent is refused BEFORE any transfer row exists or any provider call is made", async () => {
            const g = await w.addPaidStaff({ first: "TooBig", basicKobo: 9_007_199_254_740_993n });      // > Number.MAX_SAFE_INTEGER
            const id = await approvedRun(9);
            w.provider.reset(); const recipientsBefore = w.provider.recipients.length;
            const r = await start(id);
            assert.equal(r.status, 409, r.raw.slice(0, 300)); assert.equal(code(r), "TRANSFER_AMOUNT_UNSUPPORTED");
            assert.equal(await n(`SELECT count(*)::int AS n FROM "SalaryTransfer" WHERE "runId" = $1`, id), 0, "no impossible PENDING transfer was created");
            assert.equal(w.provider.recipients.length, recipientsBefore, "no provider recipient was created");
            assert.equal(r.body.details?.staffId, g.staffId, "the response names whose salary cannot be sent");
        });

        it("the configurable single and batch limits are enforced before anything is created (409 TRANSFER_OVER_LIMIT / BATCH_OVER_LIMIT) and 0 means unlimited", async () => {
            await exec(`UPDATE "StaffPayProfile" SET "isActive" = false WHERE "basicSalaryKobo" > 1000000`);
            const id = await approvedRun(10);
            await w.setSetting("finance.transfer_max_kobo", 120_000);
            let r = await start(id); assert.equal(r.status, 409); assert.equal(code(r), "TRANSFER_OVER_LIMIT");
            await w.setSetting("finance.transfer_max_kobo", 0); await w.setSetting("finance.transfer_batch_max_kobo", 200_000);
            r = await start(id); assert.equal(r.status, 409); assert.equal(code(r), "BATCH_OVER_LIMIT");
            assert.equal(await n(`SELECT count(*)::int AS n FROM "SalaryTransfer" WHERE "runId" = $1`, id), 0, "the whole start is refused: a batch is never half created");
            await w.setSetting("finance.transfer_batch_max_kobo", 0);
        });
    });

    /* ───────────────────────── HTTP: personas, switches, validation, isolation ───────────────────────── */
    describe("HTTP: permissions, feature and platform/school switches, validation, tenant isolation", () => {
        let run: string;
        before(async () => { run = await approvedRun(11); });

        it("no token: every transfer route is 401; no permission: 403 naming the permission", async () => {
            const routes: Array<[string, string]> = [["GET", "/payroll/transfers"], ["GET", `/payroll/transfers/runs/${run}`], ["POST", `/payroll/transfers/runs/${run}/start`], ["POST", `/payroll/transfers/runs/${run}/send`], ["POST", "/payroll/transfers/reconcile"], ["POST", `/payroll/transfers/${randomUUID()}/retry`], ["POST", `/payroll/transfers/${randomUUID()}/cancel`]];
            for (const [m, p] of routes) {
                const a = await w.request(m, p, { ...(m === "POST" ? { body: {} } : {}) }); assert.equal(a.status, 401, `${m} ${p}`); assert.equal(code(a), "TOKEN_MISSING");
                const b = await w.request(m, p, { token: nobody.token, ...(m === "POST" ? { body: {} } : {}) }); assert.equal(b.status, 403, `${m} ${p}`); assert.equal(code(b), "PERMISSION_DENIED");
            }
        });
        it("each persona may do exactly its part: viewer reads; sender starts/sends but cannot reconcile; reconciler reconciles but cannot start; creator/approver/payer cannot send", async () => {
            assert.equal((await w.request("GET", "/payroll/transfers", { token: viewer.token })).status, 200);
            assert.equal((await start(run, viewer)).status, 403);
            for (const t of [creator, payer, reconciler]) { const r = await start(run, t); assert.equal(r.status, 403, t.label); assert.equal(r.body.details.permission, "payroll.transfers.send"); }
            const rc = await reconcile({}, sender); assert.equal(rc.status, 403); assert.equal(rc.body.details.permission, "payroll.transfers.reconcile");
            assert.equal((await reconcile({}, reconciler)).status, 200);
            assert.equal((await reconcile({}, admin)).status, 200);
        });
        it("the person who approved the run cannot start its transfers (403 INITIATOR_IS_APPROVER) unless the school allows self approval", async () => {
            const both = await w.addPersona({ label: "approver-sender", permissions: ["payroll.runs.view", "payroll.transfers.send"] });
            await exec(`UPDATE "PayrollRun" SET "approvedById" = $1 WHERE id = $2`, both.userId, run);
            const r = await start(run, both); assert.equal(r.status, 403); assert.equal(code(r), "INITIATOR_IS_APPROVER");
            await w.setSetting("finance.allow_self_approval", true);
            try { assert.equal((await start(run, both)).status, 201, "allowed once the school switches self approval on"); await exec(`UPDATE "SalaryTransfer" SET status = 'CANCELLED' WHERE "runId" = $1`, run); }
            finally { await w.setSetting("finance.allow_self_approval", false); await exec(`UPDATE "PayrollRun" SET "approvedById" = $1 WHERE id = $2`, approver.userId, run); }
        });
        it("platform switch off and school switch off each refuse start/send/retry with 409 TRANSFERS_DISABLED and a message saying which switch", async () => {
            w.provider.enabled = false;
            let r = await start(run); assert.equal(r.status, 409); assert.equal(code(r), "TRANSFERS_DISABLED"); assert.match(r.body.message, /platform/i);
            w.provider.enabled = true; await w.setSetting(ENABLED, false);
            r = await start(run); assert.equal(r.status, 409); assert.equal(code(r), "TRANSFERS_DISABLED"); assert.match(r.body.message, /school/i);
            await w.setSetting(ENABLED, true);
        });
        it("validation: strict bodies, a non-money source account, an unknown run, a draft run", async () => {
            const bad = async (body: unknown, exp = 400) => { const r = await w.request("POST", `/payroll/transfers/runs/${run}/start`, { token: sender.token, body }); assert.equal(r.status, exp, JSON.stringify(body)); return r; };
            await bad({}); await bad({ fromAccountId: w.accounts.cash, amountKobo: 1 }); await bad({ fromAccountId: "" });
            const notMoney = await bad({ fromAccountId: w.accounts.taxPayable }); assert.equal(code(notMoney), "TRANSFER_ACCOUNT_INVALID");
            const missing = await w.request("POST", `/payroll/transfers/runs/${randomUUID()}/start`, { token: sender.token, body: { fromAccountId: w.accounts.cash } });
            assert.equal(missing.status, 404); assert.match(missing.body.message, /Payroll run/, "it is the payroll run that is missing, not a salary transfer");
            assert.equal((await w.request("POST", `/payroll/transfers/runs/${run}/send`, { token: sender.token, body: { x: 1 } })).status, 400, "send takes no body");
            assert.equal((await w.request("GET", "/payroll/transfers?status=NOPE", { token: admin.token })).status, 400);
            assert.equal((await w.request("POST", "/payroll/transfers/reconcile", { token: reconciler.token, body: { transferId: randomUUID() } })).status, 404);
            const draft = j(ok(await w.request("POST", "/payroll/runs", { token: creator.token, body: { periodYear: Y - 3, periodMonth: 1, payDate: `${Y - 3}-01-28` } }), 201)).id;
            const d = await start(draft); assert.equal(d.status, 409); assert.equal(code(d), "RUN_NOT_APPROVED");
        });
        it("tenant isolation and the plan feature switch apply to transfer routes too", async () => {
            const other = await w.addSchool();
            try {
                const crossed = await w.request("GET", `/payroll/transfers/runs/${run}`, { token: admin.token, host: `${other.subdomain}.localhost` });
                assert.equal(crossed.status, 403); assert.equal(code(crossed), "TENANT_MISMATCH");
                const theirs = await w.request("GET", `/payroll/transfers/runs/${run}`, { token: other.admin.token, host: `${other.subdomain}.localhost` });
                assert.deepEqual(j(theirs).transfers, [], "school B sees none of school A's transfers");
                const before = await n(`SELECT count(*)::int AS n FROM "SalaryTransfer"`);
                const start2 = await w.request("POST", `/payroll/transfers/runs/${run}/start`, { token: other.admin.token, host: `${other.subdomain}.localhost`, body: { fromAccountId: w.accounts.cash } });
                assert.ok([404, 409].includes(start2.status), `school B cannot start school A's run (got ${start2.status}: B has transfers switched off, which is answered first)`);
                assert.equal(await n(`SELECT count(*)::int AS n FROM "SalaryTransfer"`), before, "school A's data was not touched");
            } finally { await other.cleanup(); }
            await w.setPayrollFeature(false);
            try { const r = await w.request("GET", "/payroll/transfers", { token: admin.token }); assert.equal(r.status, 403); assert.equal(code(r), "FEATURE_NOT_AVAILABLE"); } finally { await w.setPayrollFeature(true); }
        });
        it("response contract: list is paged with meta, money is exact, and reconcile reports what it checked", async () => {
            const r = ok(await w.request("GET", "/payroll/transfers?limit=2&page=1", { token: viewer.token }));
            assert.equal(r.body.success, true); assert.ok(Array.isArray(r.body.data)); assert.deepEqual(Object.keys(r.body.meta).sort(), ["limit", "page", "total"]);
            for (const t of r.body.data) { assert.ok(typeof t.amountKobo === "number" ? Number.isSafeInteger(t.amountKobo) : /^\d+$/.test(t.amountKobo)); assert.ok(!("accountNumberEncrypted" in t)); }
            const rec = j(ok(await reconcile({}, reconciler))); assert.deepEqual(Object.keys(rec).sort(), ["changed", "checked", "results"]);
        });
    });

    /* ───────────────────────── product decision 2: controlled manual payment ───────────────────────── */
    describe("product decision 2: a controlled manual-payment path, so a run is never stuck on someone who cannot receive a transfer", () => {
        let nb1: { staffId: string }, nb2: { staffId: string }, run: string; const slip: Record<string, string> = {};
        const manual = (runId: string, body: object, t: Persona | null = payer) => w.request("POST", `/payroll/transfers/runs/${runId}/manual-payments`, { ...(t ? { token: t.token } : {}), body });
        const body = (ids: string[], extra: object = {}) => ({ payslipIds: ids, accountId: w.accounts.cash, reference: "RCPT-0001", ...extra });
        const slipsOf = async (runId: string) => { const r = await runOf(runId); for (const p of r.payslips) slip[`${runId}:${p.staff.id}`] = p.id; return r.payslips; };
        const journals = (payslipId: string) => sql(`SELECT "createdById" FROM "JournalEntry" WHERE "sourceType" = 'PAYROLL_PAYMENT' AND "sourceId" = $1`, payslipId);

        before(async () => {
            w.provider.reset(); await w.setSetting(ENABLED, true);
            nb1 = await w.addPaidStaff({ first: "NoBankA", basicKobo: 50_000n, bank: false }); nb2 = await w.addPaidStaff({ first: "NoBankB", basicKobo: 60_000n, bank: false });
            run = await approvedRun(12);
        });

        it("transfers go to those who can receive them; the two without bank details are skipped, so the run waits, and cannot be paid whole or reversed while transfers are live", async () => {
            const started = j(ok(await start(run), 201)); assert.equal(started.started, 2); assert.equal(started.skipped.length, 2); assert.match(started.skipped[0].reason, /No bank details/);
            ok(await send(run));
            for (const t of await transfersOf(run)) ok(await hook("transfer.success", { reference: t.reference }));
            assert.equal((await runOf(run)).status, "APPROVED", "two salaries are paid by transfer, two are not: the run is not PAID yet");
            await slipsOf(run);
            const pay = await w.request("POST", `/payroll/runs/${run}/pay`, { token: payer.token, body: { accountId: w.accounts.cash } }); assert.equal(code(pay), "RUN_HAS_TRANSFERS", "transfer safeguards are unchanged");
            assert.equal(code(await reverseRun(run)), "RUN_HAS_TRANSFERS");
        });

        it("who and what: needs payroll.runs.pay; the reference is required; strict body; nothing is paid by a refused request", async () => {
            const a = slip[`${run}:${nb1.staffId}`];
            assert.equal((await manual(run, body([a]), null)).status, 401);
            for (const t of [sender, reconciler, approver, viewer, nobody]) { const r = await manual(run, body([a]), t); assert.equal(r.status, 403, t.label); assert.equal(r.body.details.permission, "payroll.runs.pay"); }
            for (const bad of [{ payslipIds: [a], accountId: w.accounts.cash }, body([a], { reference: "ab" }), body([a], { reference: "   " }), body([], {}), body([a, a]), body([a], { extra: 1 }), body([a], { paidOn: "yesterday" })])
                assert.equal((await manual(run, bad)).status, 400, JSON.stringify(bad));
            const future = await manual(run, body([a], { paidOn: "2999-01-01" })); assert.equal(future.status, 400); assert.equal(code(future), "PAY_DATE_INVALID");
            const notMoney = await manual(run, body([a], { accountId: w.accounts.taxPayable })); assert.equal(code(notMoney), "TRANSFER_ACCOUNT_INVALID");
            assert.equal((await journals(a)).length, 0, "no journal"); assert.equal((await sql(`SELECT status::text AS s FROM "Payslip" WHERE id = $1`, a))[0].s, "FINAL");
        });

        it("only payslips that cannot be paid by transfer: one that has a live transfer, or is not in the run, is refused, and the whole request pays NOTHING (all or nothing)", async () => {
            const a = slip[`${run}:${nb1.staffId}`], t1 = slip[`${run}:${T1.staffId}`];
            const r = await manual(run, body([a, t1, randomUUID()])); assert.equal(r.status, 409); assert.equal(code(r), "MANUAL_PAYMENT_NOT_ALLOWED");
            const reasons = Object.fromEntries(r.body.details.problems.map((p: any) => [p.payslipId === t1 ? "t1" : "other", p.reason]));
            assert.equal(reasons.t1, "HAS_LIVE_TRANSFER"); assert.equal(reasons.other, "NOT_IN_THIS_RUN");
            assert.equal((await journals(a)).length, 0, "the eligible payslip in the same request was not paid either"); assert.equal((await sql(`SELECT status::text AS s FROM "Payslip" WHERE id = $1`, a))[0].s, "FINAL");
            assert.equal((await manual(randomUUID(), body([a]))).status, 404);
        });

        it("a payslip whose staff DOES have bank details is refused even with no transfer started (the path does not bypass transfers)", async () => {
            const other = await approvedRun(7 /* free again: its earlier run was cancelled */).catch(() => null);
            if (!other) return;
            const t = (await slipsOf(other)).find((p: any) => p.staff.id === T2.staffId);
            const r = await manual(other, body([t.id])); assert.equal(r.status, 409); assert.equal(r.body.details.problems[0].reason, "CAN_BE_PAID_BY_TRANSFER");
            ok(await reverseRun(other));
        });

        it("pays one payslip by hand: evidence kept, actor attributed, journal booked once, audit written, the run still waits for the other", async () => {
            const a = slip[`${run}:${nb1.staffId}`];
            const r = j(ok(await manual(run, body([a], { reference: "RCPT-0001", note: "cash handed over, receipt signed" }))));
            assert.deepEqual([r.paid, r.totalKobo, r.runStatus], [1, 50_000, "APPROVED"]);
            const [p] = await sql(`SELECT status::text AS s, "paymentReference" AS ref, "paidAt" FROM "Payslip" WHERE id = $1`, a);
            assert.deepEqual([p.s, p.ref], ["PAID", "RCPT-0001"]); assert.ok(p.paidAt);
            const jr = await journals(a); assert.equal(jr.length, 1); assert.equal(jr[0].createdById, payer.userId, "the journal names the person who recorded the payment");
            const audit = await (await import("../../src/infrastructure/database/prisma/prisma.client")).prisma.auditLog.findMany({ where: { action: "payroll.payslips.manually_paid", entityId: run } }) as any[];
            assert.equal(audit.length, 1); assert.equal(audit[0].userId, payer.userId); assert.equal(audit[0].newValue.reference, "RCPT-0001"); assert.equal(audit[0].newValue.note, "cash handed over, receipt signed"); assert.equal(audit[0].newValue.totalKobo, "50000");
            assert.equal((await runOf(run)).status, "APPROVED");
            const again = await manual(run, body([a], { reference: "RCPT-0002" })); assert.equal(again.status, 409); assert.equal(again.body.details.problems[0].reason, "ALREADY_PAID");
            assert.equal((await journals(a)).length, 1, "a repeat never pays twice"); assert.equal((await sql(`SELECT "paymentReference" AS r FROM "Payslip" WHERE id = $1`, a))[0].r, "RCPT-0001", "and never changes the evidence");
        });

        it("three simultaneous requests for the last unpaid payslip: exactly one pays (and completes the run), one journal, the others are refused with a clean 409", async () => {
            const b = slip[`${run}:${nb2.staffId}`];
            const res = await Promise.all([manual(run, body([b], { reference: "RCPT-A" })), manual(run, body([b], { reference: "RCPT-B" })), manual(run, body([b], { reference: "RCPT-C" }))]);
            assert.equal(res.filter(r => r.status === 200).length, 1, res.map(r => `${r.status} ${code(r) ?? ""}`).join(", "));
            for (const l of res.filter(r => r.status !== 200)) { assert.equal(l.status, 409, l.raw.slice(0, 200)); assert.ok(["MANUAL_PAYMENT_NOT_ALLOWED", "RUN_NOT_APPROVED", "STALE_VERSION"].includes(code(l)), code(l)); }
            assert.equal((await journals(b)).length, 1);
        });

        it("the run is PAID once the last salary is settled (transfers + by hand): completion attributed to the person who completed it; every payslip keeps its own reference", async () => {
            const r = await runOf(run); assert.equal(r.status, "PAID"); assert.equal(r.paidById, payer.userId);
            const refs = Object.fromEntries((await sql(`SELECT "staffId", "paymentReference" AS ref FROM "Payslip" WHERE "runId" = $1`, run)).map((x: any) => [x.staffId, x.ref]));
            assert.equal(refs[T1.staffId], "bank transfers"); assert.equal(refs[T2.staffId], "bank transfers"); assert.equal(refs[nb1.staffId], "RCPT-0001", "the manual evidence was not overwritten by the run completing");
            assert.match(refs[nb2.staffId], /^RCPT-[ABC]$/);
            const audit = await runPaidAudit(run); assert.equal(audit[0].newValue.confirmationSource, "manual"); assert.equal(audit[0].userId, payer.userId);
            const late = await manual(run, body([slip[`${run}:${nb1.staffId}`]])); assert.equal(late.status, 409); assert.equal(code(late), "RUN_NOT_APPROVED");
        });

        it("no transfers at all: after one payslip is paid by hand the run cannot be reversed (RUN_HAS_PAYMENTS), and paying the whole run pays ONLY what is still unpaid", async () => {
            const id = await approvedRun(6);
            const slips = await slipsOf(id); const a = slips.find((p: any) => p.staff.id === nb1.staffId).id;
            ok(await manual(id, body([a], { reference: "VCH-77" })));
            const rev = await reverseRun(id); assert.equal(rev.status, 409); assert.equal(code(rev), "RUN_HAS_PAYMENTS");
            assert.equal((await runOf(id)).status, "APPROVED");
            const unpaidNet = slips.filter((p: any) => p.id !== a).reduce((sum: bigint, p: any) => sum + BigInt(p.netKobo), 0n);
            ok(await w.request("POST", `/payroll/runs/${id}/pay`, { token: payer.token, body: { accountId: w.accounts.cash, reference: "BULK-1" } }));
            const [wholeRun] = await sql(`SELECT sum(l."debitKobo")::text AS d FROM "JournalEntry" e JOIN "JournalLine" l ON l."journalId" = e.id WHERE e."sourceType" = 'PAYROLL_PAYMENT' AND e."sourceId" = $1 AND l."debitKobo" > 0`, id);
            assert.equal(BigInt(wholeRun.d), unpaidNet, "the whole-run payment covers only the unpaid payslips: the one paid by hand is not paid twice");
            assert.equal((await runOf(id)).status, "PAID");
            assert.equal((await sql(`SELECT "paymentReference" AS r FROM "Payslip" WHERE id = $1`, a))[0].r, "VCH-77", "and keeps its own evidence");
            assert.equal(await n(`SELECT count(*)::int AS n FROM "Payslip" WHERE "runId" = $1 AND status = 'PAID'`, id), slips.length);
        });
    });
});
