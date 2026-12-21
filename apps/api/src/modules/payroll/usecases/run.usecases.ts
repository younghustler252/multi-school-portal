import { IPayrollRunRepository, IPayProfileRepository, ILoanRepository, IPayrollContextRepository, NewPayslip, RunSubject, StaffInfo } from "../repositories/payroll.repositories";
import { ILedgerAccountRepository } from "../../ledger/repositories/ledger-account.repository";
import { PostingService } from "../../ledger/services/posting.service";
import { IPayInputsLock } from "../services/pay-inputs-lock";
import { RunMapper } from "../mappers/payroll.mapper";
import { NumberSequenceService } from "../../../shared/services/number-sequence.service";
import { AuditService } from "../../audit/services/audit.service";
import { calculatePay, LoanDue } from "../domain/payroll-calc";
import { PayrollRunEntity, PayslipSnapshot } from "../domain/payroll.entity";
import { payrollErrors } from "../domain/payroll.errors";
import { summariseSettlement, RunSettlementSummary, Settlement } from "../domain/payroll-settlement";
import { accrualLines, firstDayOfMonth, lastDayOfMonth, monthLabel, paymentLines, payslipNumber, runNumber } from "../domain/payroll.policy";
import { FinanceSettingsReader, approvalsRequired, settingsOf } from "../../finance-settings/domain/finance-settings";
import { dayString, parseDay, todayInFinanceZone } from "../../ledger/domain/ledger.dates";
import { CreateRunDtoType, ApproveRunDtoType, RejectRunDtoType, CancelRunDtoType, ReverseRunDtoType, PayRunDtoType, ListRunsQueryType } from "../dtos/payroll.dto";
import { PayrollOptions, defaultTransaction, namesOf, resolveMoneyAccount } from "./payroll-shared";

interface Dependencies {
    payInputsLock: IPayInputsLock;
    payrollRunRepository: IPayrollRunRepository; payProfileRepository: IPayProfileRepository; loanRepository: ILoanRepository;
    payrollContextRepository: IPayrollContextRepository; ledgerAccountRepository: ILedgerAccountRepository; postingService: PostingService;
    numberSequenceService: NumberSequenceService; runMapper: RunMapper; auditService: AuditService;
    paymentContextRepository: { schoolHeader(schoolId: string): Promise<{ name: string | null; address: string | null; logoUrl: string | null }> };
    financeSettingsService?: FinanceSettingsReader;      // finance.allow_self_approval; absent in hand-built tests (default: not allowed)
    salaryTransferRepository?: { hasLiveTransfers(runId: string): Promise<boolean>; lockRun(runId: string): Promise<void>; settlementsByRun?(runId: string): Promise<Settlement[]> };      // set when salary transfers exist: a run with transfers started is not paid by hand too
}

async function loadRun(d: Pick<Dependencies, "payrollRunRepository">, id: string): Promise<PayrollRunEntity> {
    const r = await d.payrollRunRepository.findById(id);
    if (!r) throw payrollErrors.runNotFound();
    return r;
}

const respond = async (d: Dependencies, run: PayrollRunEntity) => d.runMapper.toResponse(run, await namesOf(d.payrollContextRepository, run.payslips.map(p => p.staffId)));

class Base {
    protected readonly now: () => Date;
    protected readonly transaction: <T>(fn: () => Promise<T>) => Promise<T>;
    constructor(protected readonly d: Dependencies, options: PayrollOptions = {}) {
        this.now = options.now ?? (() => new Date());
        this.transaction = options.transaction ?? defaultTransaction;
    }

    /* R3.2: a unique-key violation inside a run transition (a payslip number, or the journal's idempotency key which the posting service reports as DUPLICATE_POSTING) means ANOTHER request did the same transition first.
       Answer it as the stale-run conflict it is (409 STALE_VERSION: "reload and try again") instead of a raw "A record with this value already exists".
       If the run did NOT change underneath us the violation is a real fault and is rethrown untouched. The transaction has already rolled back. */
    /* R3.2 decision 1 (REM-040): approval only goes ahead if the run still matches the inputs it was calculated from. The calculation IS the snapshot (the stored
       payslips: amounts and lines), so it is recomputed from today's pay profiles and loans and compared, exactly; a pay profile version created after the calculation
       (that is how bank details change) and a change in WHO is paid also count. Anything different: 409 PAYROLL_STALE_INPUTS, nothing is approved or recorded.
       Call it inside the approval transaction after lockPayInputs: the profiles it returns are the ones it validated, and the only ones approval may freeze. */
    protected async assertInputsUnchanged(run: PayrollRunEntity): Promise<{ subjects: Map<string, RunSubject>; staff: Map<string, StaffInfo> }> {
        const d = this.d;
        const lastDay = lastDayOfMonth(run.periodYear, run.periodMonth);
        const subjects = await d.payProfileRepository.subjectsFor(parseDay(lastDay));
        const info = await d.payrollContextRepository.staffInfo(subjects.map(s => s.staffId));
        const active = new Set(info.filter(s => s.isActive).map(s => s.id));
        const current = new Map(subjects.filter(s => active.has(s.staffId)).map(s => [s.staffId, s]));
        const loansByStaff = new Map<string, LoanDue[]>();
        for (const l of await d.loanRepository.dueFor([...current.keys()], run.periodYear, run.periodMonth)) loansByStaff.set(l.staffId, [...(loansByStaff.get(l.staffId) ?? []), l]);

        // Everything that decides what a line posts: the line's kind, component, loan, type (earning / deduction / employer contribution), amount and BOTH posting accounts
        // (accrualLines books the approved accrual to the stored line's accounts, so a component whose accounts changed after the calculation must not be approved from the old ones).
        type SigLine = { kind: string; componentId: string | null; loanId: string | null; type: string; amountKobo: bigint; expenseAccountId: string | null; liabilityAccountId: string | null };
        const sig = (ls: SigLine[]) => ls.map(l => `${l.kind}|${l.componentId ?? ""}|${l.loanId ?? ""}|${l.type}|${l.amountKobo}|${l.expenseAccountId ?? ""}|${l.liabilityAccountId ?? ""}`).sort().join(";");
        const slips = new Map(run.payslips.map(p => [p.staffId, p]));
        const changes: { staffId: string; reason: string }[] = [];
        for (const sid of slips.keys()) if (!current.has(sid)) changes.push({ staffId: sid, reason: "NO_LONGER_PAID" });
        for (const [sid, s] of current) {
            const p = slips.get(sid);
            if (!p) { changes.push({ staffId: sid, reason: "NOT_IN_RUN" }); continue; }
            if (run.calculatedAt && s.profileCreatedAt && s.profileCreatedAt > run.calculatedAt) { changes.push({ staffId: sid, reason: "PAY_PROFILE_REPLACED" }); continue; }
            const c = calculatePay(s.basicSalaryKobo, s.assigned, loansByStaff.get(sid) ?? []);
            // Loans are compared line by line. A loan that is NEW and now due (created or started after the calculation) is a stale input; a loan on the payslip that is
            // gone (cancelled or finished) keeps its established answer, PAYROLL_STALE_LOAN; one still due with a different instalment is LOAN_CHANGED (see the end of this method).
            const noLoans = <L extends { kind: string }>(ls: L[]) => ls.filter(l => l.kind !== "LOAN");
            const loanMap = (ls: { kind: string; loanId: string | null; amountKobo: bigint }[]) => new Map(ls.filter(l => l.kind === "LOAN").map(l => [l.loanId!, l.amountKobo]));
            const same = c.grossKobo === p.grossKobo && c.employerContributionKobo === p.employerContributionKobo && sig(noLoans(c.lines)) === sig(noLoans(p.lines));
            if (!same) changes.push({ staffId: sid, reason: "PAY_CHANGED" });
            const now = loanMap(c.lines), then = loanMap(p.lines);
            if ([...now.keys()].some(id => !then.has(id))) changes.push({ staffId: sid, reason: "NEW_LOAN" });                              // newly payable
            if ([...then.keys()].some(id => !now.has(id))) changes.push({ staffId: sid, reason: "LOAN_REMOVED" });                          // cancelled or finished
            if ([...then].some(([id, amount]) => now.has(id) && now.get(id) !== amount)) changes.push({ staffId: sid, reason: "LOAN_CHANGED" });   // still due, different instalment
        }
        if (changes.length > 0) {
            if (changes.every(c => c.reason === "LOAN_REMOVED")) throw payrollErrors.staleLoan();           // the established answer when a loan on the payslip is simply gone (cancelled / finished)
            throw payrollErrors.staleInputs(changes);
        }
        // the very reads that were validated: approval freezes the payslips from these and re-reads nothing
        return { subjects: current, staff: new Map(info.map(s => [s.id, s])) };
    }

    protected async raceGuard<T>(run: PayrollRunEntity, fn: () => Promise<T>): Promise<T> {
        try { return await fn(); }
        catch (e: any) {
            if (e?.code === "P2002" || (e?.code === "P2010" && e?.meta?.code === "23505") || e?.code === "DUPLICATE_POSTING") {      // DUPLICATE_POSTING: the posting service's own "two requests raced" answer
                const fresh = await this.d.payrollRunRepository.findById(run.id);
                if (!fresh || fresh.status !== run.status || fresh.version !== run.version) throw payrollErrors.runChanged();
            }
            throw e;
        }
    }
}

export class ListRunsUseCase {
    constructor(private readonly d: Dependencies) {}
    async execute(q: ListRunsQueryType) {
        const r = await this.d.payrollRunRepository.list({ status: q.status, year: q.year }, q.page, q.limit);
        return { data: r.data.map(x => this.d.runMapper.toSummary(x)), meta: r.meta };
    }
}

export class GetRunUseCase {
    constructor(private readonly d: Dependencies) {}
    async execute(id: string) { return respond(this.d, await loadRun(this.d, id)); }
}

/* START a month's run. One run per month that is not cancelled. Nothing is worked out yet. */
export class CreateRunUseCase extends Base {
    async execute(schoolId: string, actorUserId: string, dto: CreateRunDtoType) {
        const d = this.d;
        const today = todayInFinanceZone(this.now());
        if (firstDayOfMonth(dto.periodYear, dto.periodMonth) > today) throw payrollErrors.periodFuture(dto.periodYear, dto.periodMonth);
        parseDay(dto.payDate);
        if (await d.payrollRunRepository.existsForMonth(dto.periodYear, dto.periodMonth)) throw payrollErrors.runExists(dto.periodYear, dto.periodMonth);

        const number = runNumber(String(dto.periodYear), await d.numberSequenceService.next("payroll_run", String(dto.periodYear)));
        // The check above is only a friendly early answer; the partial unique index PayrollRun_one_live_per_month is what stops two
        // simultaneous requests both creating a live run (REM-037).
        let run;
        try {
            run = await d.payrollRunRepository.create({
                runNumber: number, periodYear: dto.periodYear, periodMonth: dto.periodMonth, payDate: parseDay(dto.payDate), notes: dto.notes ?? null, createdById: actorUserId,
            });
        } catch (e) {
            if ((e as { code?: string })?.code === "P2002") throw payrollErrors.runExists(dto.periodYear, dto.periodMonth);
            throw e;
        }
        await d.auditService.log({ userId: actorUserId, schoolId, action: "payroll.run.created", entity: "PayrollRun", entityId: run.id, newValue: { runNumber: number, period: monthLabel(dto.periodYear, dto.periodMonth) } });
        return respond(d, run);
    }
}

/*
| CALCULATE (and recalculate) the run: every staff member with a pay profile in force on the last day of the month gets a draft payslip.
| If anyone's pay cannot be worked out (it would be negative) nothing is saved and the problems are returned. Active staff with no pay
| profile are listed so nobody is missed by accident.
*/
export class CalculateRunUseCase extends Base {
    async execute(id: string, schoolId: string, actorUserId: string) {
        const d = this.d;
        const run = await loadRun(d, id);
        if (run.status !== "DRAFT" && run.status !== "CALCULATED") throw payrollErrors.runState(run.status, "calculated");

        // REM-040: a calculation is atomic against every input change. It takes the exclusive pay-inputs lock FIRST, then reads the inputs and stamps calculatedAt inside the
        // same transaction: a pay change either committed before (and is in this calculation) or waits until it is committed (and is a change AFTER it, which approval refuses).
        const { payslips, subjects, totals } = await this.transaction(async () => {
            await d.payInputsLock.lock(schoolId, "approve");
            const lastDay = lastDayOfMonth(run.periodYear, run.periodMonth);
            const subjects = await d.payProfileRepository.subjectsFor(parseDay(lastDay));
            const info = await d.payrollContextRepository.staffInfo(subjects.map(s => s.staffId));
            const activeIds = new Set(info.filter(s => s.isActive).map(s => s.id));
            const paid = subjects.filter(s => activeIds.has(s.staffId));
            if (paid.length === 0) throw payrollErrors.noStaff();

            const loansByStaff = new Map<string, LoanDue[]>();
            for (const l of await d.loanRepository.dueFor(paid.map(s => s.staffId), run.periodYear, run.periodMonth)) loansByStaff.set(l.staffId, [...(loansByStaff.get(l.staffId) ?? []), l]);

            const payslips: NewPayslip[] = [], problems: { staffId: string; reason: string; shortfallKobo: string }[] = [];
            for (const s of paid) {
                const calc = calculatePay(s.basicSalaryKobo, s.assigned, loansByStaff.get(s.staffId) ?? []);
                if (calc.netKobo < 0n) { problems.push({ staffId: s.staffId, reason: "NEGATIVE_NET", shortfallKobo: (-calc.netKobo).toString() }); continue; }
                payslips.push({
                    staffId: s.staffId, grossKobo: calc.grossKobo, totalDeductionsKobo: calc.totalDeductionsKobo, netKobo: calc.netKobo, employerContributionKobo: calc.employerContributionKobo,
                    lines: calc.lines.map(l => ({ kind: l.kind, componentId: l.componentId, loanId: l.loanId, label: l.label, type: l.type, amountKobo: l.amountKobo, expenseAccountId: l.expenseAccountId, liabilityAccountId: l.liabilityAccountId, sortOrder: l.sortOrder })),
                });
            }
            if (problems.length > 0) throw payrollErrors.calcProblems(problems);

            const totals = payslips.reduce((t, p) => ({
                gross: t.gross + p.grossKobo, deductions: t.deductions + p.totalDeductionsKobo, employer: t.employer + p.employerContributionKobo, net: t.net + p.netKobo,
            }), { gross: 0n, deductions: 0n, employer: 0n, net: 0n });

            await d.payrollRunRepository.replacePayslips(id, payslips);
            const ok = await d.payrollRunRepository.transition(id, ["DRAFT", "CALCULATED"], run.version, {
                status: "CALCULATED", calculatedAt: this.now(), grossKobo: totals.gross, deductionsKobo: totals.deductions, employerCostKobo: totals.gross + totals.employer,
                netKobo: totals.net, staffCount: payslips.length, rejectionReason: null, rejectedById: null, rejectedAt: null,
            });
            if (!ok) throw payrollErrors.runChanged();
            return { payslips, subjects, totals };
        });

        const withoutProfile = (await d.payrollContextRepository.activeStaffIds()).filter(sid => !subjects.some(s => s.staffId === sid));
        const names = await namesOf(d.payrollContextRepository, withoutProfile);
        await d.auditService.log({
            userId: actorUserId, schoolId, action: "payroll.run.calculated", entity: "PayrollRun", entityId: id,
            newValue: { staff: payslips.length, withoutProfile: withoutProfile.length, grossKobo: totals.gross.toString(), netKobo: totals.net.toString() },
        });
        return { run: await respond(d, await loadRun(d, id)), withoutProfile: withoutProfile.map(sid => ({ id: sid, name: names.get(sid) ?? null })) };
    }
}

export class SubmitRunUseCase extends Base {
    async execute(id: string, schoolId: string, actorUserId: string) {
        const d = this.d;
        const run = await loadRun(d, id);
        if (run.status === "DRAFT") throw payrollErrors.notCalculated();
        if (run.status !== "CALCULATED") throw payrollErrors.runState(run.status, "submitted");
        if (run.payslips.length === 0) throw payrollErrors.noStaff();
        if (!(await d.payrollRunRepository.transition(id, ["CALCULATED"], run.version, { status: "PENDING_APPROVAL", submittedAt: this.now() }))) throw payrollErrors.runChanged();
        await d.auditService.log({ userId: actorUserId, schoolId, action: "payroll.run.submitted", entity: "PayrollRun", entityId: id, newValue: { netKobo: run.netKobo.toString() } });
        return respond(d, await loadRun(d, id));
    }
}

/*
| APPROVE (maker-checker: not the person who created the run). In one transaction: pay profiles are locked and validated, loan repayments are taken, the accrual is posted
| (see payroll.policy accrualLines), every payslip is numbered and frozen with a snapshot, and the run becomes APPROVED.
*/
export class ApproveRunUseCase extends Base {
    async execute(id: string, schoolId: string, actorUserId: string, dto: ApproveRunDtoType) {
        const d = this.d;
        const run = await loadRun(d, id);
        if (run.status !== "PENDING_APPROVAL") throw payrollErrors.runState(run.status, "approved");
        const settings = await settingsOf(d);
        if (run.createdById === actorUserId && !settings.allowSelfApproval) throw payrollErrors.selfApproval();

        // Above the school's second approval amount two different people approve: the first only records who, the second posts the run
        const steps = approvalsRequired(run.employerCostKobo, settings)   // the amount of the run is its total cost to the school (gross + employer contributions), counted once (REM-038);

        const today = todayInFinanceZone(this.now());
        const lastDay = lastDayOfMonth(run.periodYear, run.periodMonth);
        const entryDate = lastDay < today ? lastDay : today;
        const header = await d.paymentContextRepository.schoolHeader(schoolId);
        const label = monthLabel(run.periodYear, run.periodMonth);

        const firstApprovalOnly = await this.raceGuard(run, () => this.transaction(async () => {
            // REM-040: from here to the commit no pay profile in this school can change, so what is validated is what gets approved
            await d.payProfileRepository.lockPayInputs(schoolId, "approve");
            // another approval, a rejection or a recalculation may have finished while this one waited for the lock
            const fresh = await d.payrollRunRepository.findById(id);
            if (!fresh || fresh.status !== run.status || fresh.version !== run.version) throw payrollErrors.runChanged();
            const validated = await this.assertInputsUnchanged(run);

            if (steps === 2) {
                if (!run.firstApprovedById) {
                    if (!(await d.payrollRunRepository.transition(id, ["PENDING_APPROVAL"], run.version, { firstApprovedById: actorUserId, firstApprovedAt: this.now() }))) throw payrollErrors.runChanged();
                    return true;
                }
                if (run.firstApprovedById === actorUserId) throw payrollErrors.secondApproverMustDiffer();
            }

            for (const p of run.payslips) for (const l of p.lines) {
                if (l.kind === "LOAN" && !(await d.loanRepository.applyRepayment(l.loanId!, p.id, l.amountKobo))) throw payrollErrors.staleLoan();
            }
            const posted = await d.postingService.post({
                entryDate, description: `Payroll ${run.runNumber}: ${label}`, sourceType: "PAYROLL_ACCRUAL", sourceId: run.id, purpose: "ACCRUE",
                lines: accrualLines(run.payslips), actorUserId,
            });

            const year = today.slice(0, 4);
            for (const p of run.payslips) {
                const person = validated.staff.get(p.staffId);          // the identity read under the same lock
                const bank = validated.subjects.get(p.staffId)!.bank;          // never re-read: the validated version (REM-040)
                const number = payslipNumber(year, await d.numberSequenceService.next("payslip", year));
                const snapshot: PayslipSnapshot = {
                    payslipNumber: number, school: { name: header.name, address: header.address, logoUrl: header.logoUrl },
                    staff: { id: p.staffId, name: person?.name ?? "", employeeId: person?.employeeId ?? null, designation: person?.designation ?? null, department: person?.department ?? null },
                    period: { year: run.periodYear, month: run.periodMonth, label }, payDate: dayString(run.payDate),
                    bank,
                    lines: p.lines.map(l => ({ label: l.label, type: l.type, kind: l.kind, amountKobo: l.amountKobo.toString() })),
                    grossKobo: p.grossKobo.toString(), totalDeductionsKobo: p.totalDeductionsKobo.toString(), netKobo: p.netKobo.toString(), employerContributionKobo: p.employerContributionKobo.toString(),
                };
                await d.payrollRunRepository.finalizePayslip(p.id, number, snapshot);
            }
            const ok = await d.payrollRunRepository.transition(id, ["PENDING_APPROVAL"], run.version, { status: "APPROVED", approvedById: actorUserId, approvedAt: this.now(), accrualJournalId: posted.journal.id });
            if (!ok) throw payrollErrors.runChanged();
            return false;
        }));

        if (firstApprovalOnly) {
            await d.auditService.log({ userId: actorUserId, schoolId, action: "payroll.run.first_approved", entity: "PayrollRun", entityId: id, oldValue: { status: "PENDING_APPROVAL" }, newValue: { status: "PENDING_APPROVAL", approvalsReceived: 1, approvalsRequired: 2 } });
            return { ...(await respond(d, await loadRun(d, id))), approvalsRequired: 2, approvalsReceived: 1 };
        }
        await d.auditService.log({
            userId: actorUserId, schoolId, action: "payroll.run.approved", entity: "PayrollRun", entityId: id,
            oldValue: { status: "PENDING_APPROVAL" }, newValue: { status: "APPROVED", note: dto.note ?? null, grossKobo: run.grossKobo.toString(), netKobo: run.netKobo.toString(), staff: run.staffCount },
        });
        return respond(d, await loadRun(d, id));
    }
}

/* REJECT sends the run back to be fixed and calculated again; the reason is kept. */
export class RejectRunUseCase extends Base {
    async execute(id: string, schoolId: string, actorUserId: string, dto: RejectRunDtoType) {
        const d = this.d;
        const run = await loadRun(d, id);
        if (run.status !== "PENDING_APPROVAL") throw payrollErrors.runState(run.status, "rejected");
        if (run.createdById === actorUserId && !(await settingsOf(d)).allowSelfApproval) throw payrollErrors.selfApproval();
        const reason = dto.reason.trim();
        if (!reason) throw payrollErrors.reasonRequired();
        if (!(await d.payrollRunRepository.transition(id, ["PENDING_APPROVAL"], run.version, { status: "CALCULATED", rejectedById: actorUserId, rejectedAt: this.now(), rejectionReason: reason, firstApprovedById: null, firstApprovedAt: null }))) throw payrollErrors.runChanged();
        await d.auditService.log({ userId: actorUserId, schoolId, action: "payroll.run.rejected", entity: "PayrollRun", entityId: id, oldValue: { status: "PENDING_APPROVAL" }, newValue: { status: "CALCULATED", reason } });
        return respond(d, await loadRun(d, id));
    }
}

/* CANCEL a run that has not been approved. Nothing was posted, so nothing is reversed. */
export class CancelRunUseCase extends Base {
    async execute(id: string, schoolId: string, actorUserId: string, dto: CancelRunDtoType) {
        const d = this.d;
        const run = await loadRun(d, id);
        if (!["DRAFT", "CALCULATED", "PENDING_APPROVAL"].includes(run.status)) throw payrollErrors.runState(run.status, "cancelled");
        const reason = dto.reason.trim();
        if (!reason) throw payrollErrors.reasonRequired();
        if (!(await d.payrollRunRepository.transition(id, ["DRAFT", "CALCULATED", "PENDING_APPROVAL"], run.version, { status: "CANCELLED", cancelledAt: this.now(), cancelledById: actorUserId, cancelReason: reason }))) throw payrollErrors.runChanged();
        await d.auditService.log({ userId: actorUserId, schoolId, action: "payroll.run.cancelled", entity: "PayrollRun", entityId: id, oldValue: { status: run.status }, newValue: { status: "CANCELLED", reason } });
        return respond(d, await loadRun(d, id));
    }
}

/*
| REVERSE an approved run that has not been paid (it was wrong). The accrual is reversed in the books, loan repayments are put back, the payslips
| are voided, and the run is cancelled so the month can be run again. A paid run cannot be undone this way.
*/
export class ReverseRunUseCase extends Base {
    async execute(id: string, schoolId: string, actorUserId: string, dto: ReverseRunDtoType) {
        const d = this.d;
        const run = await loadRun(d, id);
        if (run.status !== "APPROVED") throw payrollErrors.runState(run.status, "reversed");
        const reason = dto.reason.trim();
        if (!reason) throw payrollErrors.reasonRequired();
        // Cheap early answer; the check that counts is the one inside the transaction below (REM-044).
        if (await d.salaryTransferRepository?.hasLiveTransfers(id)) throw payrollErrors.hasTransfersReverse();
        if (run.payslips.some(p => p.status === "PAID")) throw payrollErrors.hasPayments();         // a payslip paid by hand: its cash journal would be left without its accrual

        await this.raceGuard(run, () => this.transaction(async () => {
            await d.payInputsLock.lock(schoolId, "change");          // REM-040: restoring loan repayments changes what another run would deduct
            // Claim the run first (compare-and-set locks its row): a transfer start that is queued behind this sees CANCELLED and is refused,
            // and one that got in first is seen here, so the accrual is never reversed under a transfer that is moving or has paid.
            const ok = await d.payrollRunRepository.transition(id, ["APPROVED"], run.version, { status: "CANCELLED", cancelledAt: this.now(), cancelledById: actorUserId, cancelReason: reason });
            if (!ok) throw payrollErrors.runChanged();
            if (await d.salaryTransferRepository?.hasLiveTransfers(id)) throw payrollErrors.hasTransfersReverse();
            await d.postingService.reverse(run.accrualJournalId!, { reason, entryDate: dto.entryDate, actorUserId });
            await d.loanRepository.reverseRepayments(run.payslips.map(p => p.id), this.now());
            await d.payrollRunRepository.markPayslipsVoid(id);
        }));
        await d.auditService.log({ userId: actorUserId, schoolId, action: "payroll.run.reversed", entity: "PayrollRun", entityId: id, oldValue: { status: "APPROVED" }, newValue: { status: "CANCELLED", reason } });
        return respond(d, await loadRun(d, id));
    }
}

/* PAY an approved run: Dr Salaries payable (each person), Cr the money account. Version 1 records the payment; it does not send money. */
export class PayRunUseCase extends Base {
    async execute(id: string, schoolId: string, actorUserId: string, dto: PayRunDtoType) {
        const d = this.d;
        const run = await loadRun(d, id);
        if (run.status !== "APPROVED") throw payrollErrors.notApproved(run.status);
        if (await d.salaryTransferRepository?.hasLiveTransfers(id)) throw payrollErrors.hasTransfers();

        const today = todayInFinanceZone(this.now());
        const paidOn = dto.paidOn ?? today;
        parseDay(paidOn);
        if (paidOn > today) throw payrollErrors.payDateInvalid("The payment date cannot be in the future");
        if (paidOn < firstDayOfMonth(run.periodYear, run.periodMonth)) throw payrollErrors.payDateInvalid("The payment cannot be dated before the month it pays");
        const account = await resolveMoneyAccount(d.ledgerAccountRepository, dto.accountId);

        let settledKobo = 0n; let runLevel!: RunSettlementSummary;
        await this.raceGuard(run, () => this.transaction(async () => {
            // R3.2 review: the SAME run lock as per-payslip manual payment and as starting transfers, taken FIRST. Everything below is read under it, because a payslip paid by
            // hand changes the payslip but NOT the run's status or version, so the compare-and-set on the run cannot see it. Whichever request wins the lock, the other
            // reloads and sees the result: the same payslip can never be posted twice.
            await d.salaryTransferRepository?.lockRun(id);
            const locked = await loadRun(d, id);
            if (locked.status !== "APPROVED") throw payrollErrors.notApproved(locked.status);
            if (await d.salaryTransferRepository?.hasLiveTransfers(id)) throw payrollErrors.hasTransfers();
            const unpaid = locked.payslips.filter(p => p.status !== "PAID");          // payslips already paid by hand are not paid again
            // the run-level fields describe the WHOLE settlement: this payment AND any payslips already paid by hand earlier (with their own dates, accounts and references), see payroll-settlement.ts
            const earlier = (await d.salaryTransferRepository?.settlementsByRun?.(id)) ?? [];
            const settlement = runLevel = summariseSettlement([...earlier, { via: "MANUAL", paidOn, accountId: account.id, reference: dto.reference ?? null }], paidOn);
            settledKobo = unpaid.reduce((sum, p) => sum + p.netKobo, 0n);
            const posted = await d.postingService.post({
                entryDate: paidOn, description: `Salaries paid ${run.runNumber}`, sourceType: "PAYROLL_PAYMENT", sourceId: run.id, purpose: "PAY",
                lines: paymentLines(unpaid, account.id), actorUserId,
            });
            const ok = await d.payrollRunRepository.transition(id, ["APPROVED"], locked.version, {
                status: "PAID", paidAt: this.now(), paidById: actorUserId, paidOn: parseDay(settlement.paidOn), paidFromAccountId: settlement.paidFromAccountId, paymentReference: settlement.paymentReference, paymentJournalId: posted.journal.id,
            });
            if (!ok) throw payrollErrors.runChanged();
            await d.payrollRunRepository.markPayslipsPaid(id, this.now(), dto.reference ?? null);
        }));
        await d.auditService.log({
            userId: actorUserId, schoolId, action: "payroll.run.paid", entity: "PayrollRun", entityId: id,
            newValue: { netKobo: run.netKobo.toString(), paidNowKobo: settledKobo.toString(), accountId: account.id, paidOn, reference: dto.reference ?? null, runPaidOn: runLevel.paidOn, runPaidFromAccountId: runLevel.paidFromAccountId, runPaymentReference: runLevel.paymentReference },
        });
        return respond(d, await loadRun(d, id));
    }
}
