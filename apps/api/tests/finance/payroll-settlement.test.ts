/* The rule that decides what a run's own paidOn / paidFromAccountId / paymentReference say (R3.2 final review). Pure: no database. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { summariseSettlement, settledWithTransfers, BANK_TRANSFERS, MANUAL_SEE_PAYSLIPS, MIXED_SEE_PAYSLIPS, Settlement } from "../../src/modules/payroll/domain/payroll-settlement";

const T = (paidOn: string, accountId = "cash"): Settlement => ({ via: "TRANSFER", paidOn, accountId, reference: null });
const M = (paidOn: string, accountId = "cash", reference: string | null = "R1"): Settlement => ({ via: "MANUAL", paidOn, accountId, reference });
const FALLBACK = "2026-10-20";

describe("run-level settlement summary", () => {
    it("only transfers: the established 'bank transfers' label, the latest confirmation day, the account when it is one", () => {
        const s = summariseSettlement([T("2026-10-18"), T("2026-10-20")], FALLBACK);
        assert.deepEqual([s.kind, s.paidOn, s.paidFromAccountId, s.paymentReference], ["TRANSFERS", "2026-10-20", "cash", BANK_TRANSFERS]);
    });
    it("only by hand, one payment: exactly what was entered", () => {
        const s = summariseSettlement([M("2025-01-20", "bank", "RCPT-100")], FALLBACK);
        assert.deepEqual([s.kind, s.paidOn, s.paidFromAccountId, s.paymentReference], ["MANUAL", "2025-01-20", "bank", "RCPT-100"]);
    });
    it("only by hand, one shared reference and account: kept; the date is the latest", () => {
        const s = summariseSettlement([M("2025-02-18", "cash", "X"), M("2025-02-10", "cash", "X")], FALLBACK);
        assert.deepEqual([s.paidOn, s.paidFromAccountId, s.paymentReference], ["2025-02-18", "cash", "X"]);
    });
    it("only by hand, several references or accounts: no single reference or account is claimed", () => {
        const s = summariseSettlement([M("2025-03-05", "cash", "A"), M("2025-03-12", "bank", "B")], FALLBACK);
        assert.deepEqual([s.paidOn, s.paidFromAccountId, s.paymentReference, s.accountIds], ["2025-03-12", null, MANUAL_SEE_PAYSLIPS, ["bank", "cash"]]);
    });
    it("by hand where one payment has no reference and another does: not presented as one reference", () => {
        assert.equal(summariseSettlement([M("2025-03-05", "cash", null), M("2025-03-06", "cash", "B")], FALLBACK).paymentReference, MANUAL_SEE_PAYSLIPS);
        assert.equal(summariseSettlement([M("2025-03-05", "cash", null)], FALLBACK).paymentReference, null, "a whole-run payment entered with no reference stays without one");
    });
    it("a reference is never rewritten: surrounding spaces only are trimmed", () => {
        assert.equal(summariseSettlement([M("2025-01-01", "cash", "  RCPT 9  ")], FALLBACK).paymentReference, "RCPT 9");
    });
    it("transfers and by hand: never just 'bank transfers'; the date is the latest of all; the account only when every payment used it", () => {
        const same = summariseSettlement([T("2026-10-20"), M("2026-10-05")], FALLBACK);
        assert.deepEqual([same.kind, same.paidOn, same.paidFromAccountId, same.paymentReference, same.transfers, same.manual], ["MIXED", "2026-10-20", "cash", MIXED_SEE_PAYSLIPS, 1, 1]);
        assert.notEqual(same.paymentReference, BANK_TRANSFERS);
        assert.equal(summariseSettlement([T("2026-10-20", "cash"), M("2026-10-21", "bank")], FALLBACK).paidFromAccountId, null);
        assert.equal(summariseSettlement([T("2026-10-20"), M("2026-10-21")], FALLBACK).paidOn, "2026-10-21", "a hand payment dated after the transfer is the latest");
    });
    it("no payment recorded (nothing to pay): dated by the fallback day, no account, no reference", () => {
        const s = summariseSettlement([], FALLBACK); assert.deepEqual([s.paidOn, s.paidFromAccountId, s.paymentReference], [FALLBACK, null, null]);
    });
    it("a returned transfer must reopen exactly the runs whose settlement included transfers", () => {
        assert.equal(settledWithTransfers(BANK_TRANSFERS), true); assert.equal(settledWithTransfers(MIXED_SEE_PAYSLIPS), true);
        for (const r of ["RCPT-100", MANUAL_SEE_PAYSLIPS, null, undefined, ""]) assert.equal(settledWithTransfers(r), false, String(r));
    });
});
