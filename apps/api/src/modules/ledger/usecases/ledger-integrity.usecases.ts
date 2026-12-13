import type { ISchoolRepository } from "../../school/repositories/school.repository";
import { ILedgerIntegrityRepository } from "../repositories/ledger-integrity.repository";
import { IntegrityFinding, IntegrityReport, buildReport, systemAccountFindings } from "../domain/ledger-integrity";
import { FINANCE_TIMEZONE } from "../domain/ledger.constants";
import { AuditService } from "../../audit/services/audit.service";
import { ActorType } from "../../audit/domain/audit.enums";
import { runSchoolSweep, listSweepSource, SweepRunControl } from "../../../infrastructure/jobs/sweep/school-sweep";
import { sweepDefaults } from "../../../infrastructure/jobs/sweep/sweep-settings";

export const INTEGRITY_ACTOR_ID = "SYSTEM_LEDGER_INTEGRITY";

/* Runs every check against the school whose tenant context is open, and returns what it found. Read-only. */
export class RunLedgerIntegrityCheckUseCase {
    constructor(private readonly d: { ledgerIntegrityRepository: ILedgerIntegrityRepository }, private readonly now: () => Date = () => new Date()) {}

    async execute(): Promise<IntegrityReport> {
        const r = this.d.ledgerIntegrityRepository;
        const findings: IntegrityFinding[] = [
            ...await r.unbalancedJournals(),
            ...await r.trialBalance(),
            ...await r.reversalProblems(),
            ...await r.periodProblems(FINANCE_TIMEZONE),
            ...await r.duplicateOpeningBalances(),
            ...await r.linesOnDeletedAccounts(),
            ...await r.feesControls(),
            ...await r.expensesControls(),
            ...await r.payrollControls(),
            ...systemAccountFindings(await r.systemAccounts()),
        ];
        return buildReport(findings, this.now());
    }
}

export interface SchoolRef { id: string; name: string; schemaName: string }
export interface IntegrityRunSummary {
    schools: number; clean: number;
    failing: Array<{ schoolId: string; name: string; byCheck: IntegrityReport["byCheck"] }>;
    crashed: Array<{ schoolId: string; name: string; error: string }>;
}

/*
| NIGHTLY RUN over every school that has a database schema. One school failing, or crashing, never stops the others.
| A school with findings gets an audit entry (system actor) so the platform team can see it, and is returned to the caller
| (the worker reports it to Sentry). A clean school writes nothing.
*/
export class RunLedgerIntegrityForAllSchoolsUseCase {
    constructor(
        private readonly d: { runLedgerIntegrityCheckUseCase: RunLedgerIntegrityCheckUseCase; auditService: AuditService; schoolRepository?: ISchoolRepository },
        /** Tests only: a plain list instead of the paginated school source. */
        private readonly listSchools?: () => Promise<SchoolRef[]>,
    ) {}

    /**
     * One sweep occurrence (R0.6). Schools are read in keyset pages and checked a few at a time (never more than the shared sweep
     * limit); a school that crashes or is slow never stops the others. The audit entry for a failing school has a deterministic id
     * built from this occurrence and the school, so a retry or replay cannot write it twice.
     */
    async execute(control: SweepRunControl = {}): Promise<IntegrityRunSummary> {
        const summary: IntegrityRunSummary = { schools: 0, clean: 0, failing: [], crashed: [] };
        const report = await runSchoolSweep({
            sweep: "ledger-integrity",
            source: this.listSchools ? listSweepSource(this.listSchools) : this.d.schoolRepository!,
            ...sweepDefaults(control), job: control.job, shouldStop: control.shouldStop, onReport: control.onReport,
            runSchool: async (school, ctx) => {
                const report = await this.d.runLedgerIntegrityCheckUseCase.execute();
                if (report.ok) { summary.clean++; return; }

                summary.failing.push({ schoolId: school.id, name: school.name, byCheck: report.byCheck });
                await this.d.auditService.log({
                    userId: INTEGRITY_ACTOR_ID, schoolId: school.id, actorType: ActorType.SYSTEM, action: "finance.integrity.failed",
                    entity: "Finance", entityId: school.id, newValue: { byCheck: report.byCheck, firstFindings: report.findings.slice(0, 10) },
                    idempotencyKey: ctx.idempotencyKey,
                });
            },
            onFailure: async (school, err) => {
                summary.crashed.push({ schoolId: school.id, name: school.name, error: err instanceof Error ? err.message : String(err) });
            },
        });
        summary.schools = report.discovered;
        summary.failing.sort((x, y) => x.schoolId.localeCompare(y.schoolId));
        summary.crashed.sort((x, y) => x.schoolId.localeCompare(y.schoolId));
        return summary;
    }
}

// Schools whose own schema is built and that are switched on
