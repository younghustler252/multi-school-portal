/*
| WHAT THE RUN-LEVEL PAYMENT FIELDS SAY (R3.2 final review).
|
| A payroll run has ONE paidOn, ONE paidFromAccountId and ONE paymentReference, but its salaries can be settled by several payments: bank transfers (one journal each,
| dated the day the bank confirmed it) and payments by hand (one journal each, dated, with their own account and reference). The run-level fields must therefore
| DESCRIBE THE WHOLE SETTLEMENT and never claim more than the payments recorded. They are derived from the payments themselves, never from "today" or a fixed label:
|
|   paidOn             the day the run became fully paid: the LATEST date of its payments. (Each payment keeps its own date on its journal.)
|   paidFromAccountId  the money account when every payment came from the same one; otherwise null (there is no single account to name).
|   paymentReference   all bank transfers .............. "bank transfers" (the established label)
|                      all by hand, one reference ...... that reference, exactly as entered
|                      all by hand, several references .. "manual payments (see payslips)"  (each payslip keeps its own reference)
|                      transfers AND by hand ............ "bank transfers and manual payments (see payslips)"  (never just "bank transfers")
|
| The two "(see payslips)" labels and "bank transfers" are the only reserved wordings; a person's own reference is never rewritten.
*/
export const BANK_TRANSFERS = "bank transfers";                                                   // the reference of a payslip (and of a run) paid only by confirmed transfers
export const MANUAL_SEE_PAYSLIPS = "manual payments (see payslips)";                              // a run paid by hand with more than one reference
export const MIXED_SEE_PAYSLIPS = "bank transfers and manual payments (see payslips)";           // a run paid by both

/** One recorded payment of one payslip: a confirmed transfer, or a payment by hand. `paidOn` is the day on its journal ("YYYY-MM-DD"). */
export interface Settlement { via: "TRANSFER" | "MANUAL"; paidOn: string; accountId: string; reference: string | null }

export type SettlementKind = "TRANSFERS" | "MANUAL" | "MIXED";

export interface RunSettlementSummary {
    kind: SettlementKind;
    paidOn: string;
    paidFromAccountId: string | null;
    paymentReference: string | null;
    /** The breakdown the audit trail keeps (the run-level fields cannot hold it). */
    transfers: number; manual: number; accountIds: string[]; dates: string[]; references: (string | null)[];
}

/** True when the run-level reference says bank transfers took part (so a returned transfer must reopen the run). */
export const settledWithTransfers = (paymentReference: string | null | undefined): boolean => paymentReference === BANK_TRANSFERS || paymentReference === MIXED_SEE_PAYSLIPS;

export function summariseSettlement(items: Settlement[], fallbackDay: string): RunSettlementSummary {
    const transfers = items.filter(i => i.via === "TRANSFER").length, manual = items.length - transfers;
    const distinct = <T>(xs: T[]) => [...new Set(xs)];
    const accountIds = distinct(items.map(i => i.accountId)).sort(), dates = distinct(items.map(i => i.paidOn)).sort();
    const manualReferences = distinct(items.filter(i => i.via === "MANUAL").map(i => i.reference?.trim() || null));
    const kind: SettlementKind = transfers > 0 && manual > 0 ? "MIXED" : transfers > 0 ? "TRANSFERS" : "MANUAL";
    const paymentReference = kind === "TRANSFERS" ? BANK_TRANSFERS : kind === "MIXED" ? MIXED_SEE_PAYSLIPS : manualReferences.length === 1 ? manualReferences[0] : manualReferences.length === 0 ? null : MANUAL_SEE_PAYSLIPS;
    return {
        kind, paidOn: dates.length > 0 ? dates[dates.length - 1] : fallbackDay,
        paidFromAccountId: accountIds.length === 1 ? accountIds[0] : null, paymentReference,
        transfers, manual, accountIds, dates, references: manualReferences,
    };
}
