import { IPayrollRunRepository } from "../../payroll/repositories/payroll.repositories";
import { ISalaryTransferRepository } from "../repositories/salary-transfer.repository";
import { ILedgerAccountRepository } from "../../ledger/repositories/ledger-account.repository";
import { PostingService } from "../../ledger/services/posting.service";
import { AuditService } from "../../audit/services/audit.service";
import { TransferOutcomeService } from "./transfer-outcome.service";
import { PayrollRunEntity } from "../../payroll/domain/payroll.entity";
import { payrollErrors } from "../../payroll/domain/payroll.errors";
import { firstDayOfMonth, lastDayOfMonth } from "../../payroll/domain/payroll.policy";
import { PayrollOptions, defaultTransaction, resolveMoneyAccount } from "../../payroll/usecases/payroll-shared";
import { dayString, parseDay, todayInFinanceZone } from "../../ledger/domain/ledger.dates";
import { koboOut } from "../../ledger/mappers/kobo";
import { transferErrors } from "../domain/transfer.errors";
import { ManualPaymentsDtoType } from "../dtos/transfer.dto";

interface Dependencies {
    payrollRunRepository: IPayrollRunRepository; salaryTransferRepository: ISalaryTransferRepository; ledgerAccountRepository: ILedgerAccountRepository;
    postingService: PostingService; transferOutcomeService: TransferOutcomeService; auditService: AuditService;
}

/*
| PAY BY HAND the payslips of an APPROVED run that cannot be paid by bank transfer (R3.2, product decision 2).
|
| A run must never be stuck because one person cannot receive a transfer. This is the one controlled way to finish it, and it is deliberately narrow:
|   * who: payroll.runs.pay (the same permission as paying a whole run by hand). The person is recorded on the journal, the payslip's run and the audit trail;
|   * which payslips: ONLY a payslip with net pay, still FINAL, that has NO live transfer (pending, sending, processing, unknown or paid) AND whose pay profile has NO usable
|     bank details. A payslip that CAN be paid by transfer is refused (use the transfer, retry it, or fix the bank details): this path does not bypass transfer safeguards;
|   * evidence: a payment reference is required (receipt, voucher or bank slip number), plus an optional note;
|   * all or nothing: if any listed payslip is not eligible, NOTHING is paid and each problem is named;
|   * no double payment: one journal per payslip (key = the payslip), the payslip changes FINAL -> PAID only once, and the check is repeated under the run's lock;
|   * when the last unpaid salary of the run is settled (by a confirmed transfer or by hand) the run becomes PAID, through the same completion as transfers.
| Nothing here can undo a payment; a run with a payslip paid by hand cannot be reversed (RUN_HAS_PAYMENTS).
*/
export class ManualPayslipPaymentsUseCase {
    private readonly transaction: <T>(fn: () => Promise<T>) => Promise<T>;
    private readonly now: () => Date;
    constructor(private readonly d: Dependencies, options: PayrollOptions = {}) { this.transaction = options.transaction ?? defaultTransaction; this.now = options.now ?? (() => new Date()); }

    async execute(runId: string, schoolId: string, actorUserId: string, dto: ManualPaymentsDtoType) {
        const d = this.d;
        const run = await this.loadApproved(runId);
        const today = todayInFinanceZone(this.now());
        const paidOn = dto.paidOn ?? today;
        parseDay(paidOn);
        if (paidOn > today) throw payrollErrors.payDateInvalid("The payment date cannot be in the future");
        if (paidOn < firstDayOfMonth(run.periodYear, run.periodMonth)) throw payrollErrors.payDateInvalid("The payment cannot be dated before the month it pays");
        const account = await resolveMoneyAccount(d.ledgerAccountRepository, dto.accountId).catch(e => { throw transferErrors.accountInvalid(e.message); });
        const reference = dto.reference.trim();

        const paid: { id: string; staffId: string; netKobo: bigint }[] = [];
        await this.transaction(async () => {
            await d.salaryTransferRepository.lockRun(runId);                                      // the same lock as start / reverse: nothing slips in between the check and the payment
            const current = await this.loadApproved(runId);
            const problems = await this.problems(current, dto.payslipIds);
            if (problems.length > 0) throw transferErrors.manualPaymentNotAllowed(problems);
            for (const id of dto.payslipIds) {
                const p = current.payslips.find(x => x.id === id)!;
                await d.postingService.post({
                    entryDate: paidOn, description: `Salary paid by hand ${current.runNumber} ${p.payslipNumber ?? ""}`.trim(), sourceType: "PAYROLL_PAYMENT", sourceId: p.id, purpose: "MANUAL",
                    lines: [{ systemKey: "SALARIES_PAYABLE", debitKobo: p.netKobo, partyType: "STAFF", partyId: p.staffId }, { accountId: account.id, creditKobo: p.netKobo }],
                    actorUserId,
                });
                if (!(await d.payrollRunRepository.markPayslipPaid(p.id, this.now(), reference))) throw payrollErrors.runChanged();
                paid.push({ id: p.id, staffId: p.staffId, netKobo: p.netKobo });
            }
        }).catch(e => { if (e?.code === "DUPLICATE_POSTING") throw transferErrors.manualPaymentNotAllowed(dto.payslipIds.map(payslipId => ({ payslipId, reason: "ALREADY_PAID" }))); throw e; });

        const total = paid.reduce((s, p) => s + p.netKobo, 0n);
        const runPaid = await d.transferOutcomeService.completeRunIfPaid(runId, { source: "manual", schoolId, actorUserId });
        await d.auditService.log({
            userId: actorUserId, schoolId, action: "payroll.payslips.manually_paid", entity: "PayrollRun", entityId: runId,
            newValue: { payslipIds: paid.map(p => p.id), staffIds: paid.map(p => p.staffId), totalKobo: total.toString(), accountId: account.id, paidOn, reference, note: dto.note ?? null, runPaid: runPaid },
        });
        const fresh = await this.loadApproved(runId).catch(() => null);
        return { paid: paid.length, totalKobo: koboOut(total), runStatus: runPaid ? "PAID" : (fresh?.status ?? "PAID"), payslips: paid.map(p => ({ id: p.id, staffId: p.staffId, netKobo: koboOut(p.netKobo), reference, paidOn })) };
    }

    private async loadApproved(runId: string): Promise<PayrollRunEntity> {
        const run = await this.d.payrollRunRepository.findById(runId);
        if (!run) throw payrollErrors.runNotFound();
        if (run.status !== "APPROVED") throw transferErrors.runNotApproved(run.status);
        return run;
    }

    /** Every reason a listed payslip may not be paid by hand. Empty = all of them may. */
    private async problems(run: PayrollRunEntity, ids: string[]): Promise<{ payslipId: string; reason: string }[]> {
        const d = this.d, out: { payslipId: string; reason: string }[] = [];
        const live = await d.salaryTransferRepository.payslipsWithLiveTransfer(ids);
        const day = lastDayOfMonth(run.periodYear, run.periodMonth);
        for (const id of ids) {
            const p = run.payslips.find(x => x.id === id);
            if (!p) { out.push({ payslipId: id, reason: "NOT_IN_THIS_RUN" }); continue; }
            if (p.status === "PAID") { out.push({ payslipId: id, reason: "ALREADY_PAID" }); continue; }
            if (p.status !== "FINAL" || p.netKobo <= 0n) { out.push({ payslipId: id, reason: "NOTHING_TO_PAY" }); continue; }
            if (live.has(id)) { out.push({ payslipId: id, reason: "HAS_LIVE_TRANSFER" }); continue; }
            const b = await d.salaryTransferRepository.payoutDetails(p.staffId, day);
            if (b?.bankCode && b.accountNumberEncrypted && b.accountName && b.accountLast4) out.push({ payslipId: id, reason: "CAN_BE_PAID_BY_TRANSFER" });
        }
        return out;
    }
}
