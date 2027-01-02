import { NotFoundError, PermissionDeniedError, FeatureNotAvailableError } from "../../../shared/errors/domain.errors";
import { REPORTS, REPORT_BY_KEY, ReportContext, ReportDefinition } from "./report-catalogue";
import { MAX_REPORT_ROWS, ReportResult, reportTooLarge } from "../domain/report.types";
import { toCsv } from "../domain/csv";

/* Who is asking: what they may do (from their role) and what the school's plan includes. */
export interface ReportCaller {
    can(permission: string): boolean;
    hasFeature(feature: string): Promise<boolean>;
}

type Dependencies = Omit<ReportContext, "now" | "maxRows">;
type Snapshot = <T>(fn: () => Promise<T>) => Promise<T>;
interface Options { now?: () => Date; maxRows?: number; snapshot?: Snapshot }

/*
| REM-059: a report that counts rows and then reads them runs both inside one REPEATABLE READ transaction, so rows committed in between are
| invisible to the read and it can never load more than was counted. The repositories join the transaction through getTenantClient().
*/
const repeatableRead: Snapshot = async fn => {
    const { withTenantTransaction } = await import("../../../infrastructure/database/prisma/prisma.client");
    return withTenantTransaction(async () => fn(), { isolationLevel: "RepeatableRead", timeout: 120_000 });
};

/*
| THE REPORT ENGINE (brief 9.3): one service runs every report in the catalogue the same way. It checks the permission and the plan
| feature, validates the settings, builds the table, and refuses a table too large to return. Exports use the same run, then write a file.
*/
export class ReportEngine {
    private readonly now: () => Date;
    private readonly maxRows: number;
    private readonly snapshot: Snapshot;
    constructor(private readonly d: Dependencies, options: Options = {}) { this.now = options.now ?? (() => new Date()); this.maxRows = options.maxRows ?? MAX_REPORT_ROWS; this.snapshot = options.snapshot ?? repeatableRead; }

    private context(): ReportContext {
        const d = this.d;
        return {
            now: this.now(), maxRows: this.maxRows,
            ledgerReportRepository: d.ledgerReportRepository, statementRepository: d.statementRepository, accountBalancesUseCase: d.accountBalancesUseCase,
            cashBookUseCase: d.cashBookUseCase, expenseReportUseCase: d.expenseReportUseCase, creditorsReportUseCase: d.creditorsReportUseCase,
            ageingReportUseCase: d.ageingReportUseCase, collectionsReportUseCase: d.collectionsReportUseCase, payrollSummaryUseCase: d.payrollSummaryUseCase,
        };
    }

    /* The reports this person may run, and whether the school's plan includes each. */
    async catalogue(caller: ReportCaller) {
        const out = [];
        for (const r of REPORTS) {
            if (!caller.can(r.permission)) continue;
            const available = r.feature ? await caller.hasFeature(r.feature) : true;
            out.push({ key: r.key, title: r.title, description: r.description, permission: r.permission, feature: r.feature, available, canExport: caller.can("finance.reports.export") });
        }
        return out;
    }

    private async authorize(key: string, caller: ReportCaller): Promise<ReportDefinition> {
        const def = REPORT_BY_KEY.get(key);
        if (!def) throw new NotFoundError("Report");
        if (!caller.can(def.permission)) throw new PermissionDeniedError(def.permission);
        if (def.feature && !(await caller.hasFeature(def.feature))) throw new FeatureNotAvailableError(def.feature);
        return def;
    }

    async run(key: string, rawParams: unknown, caller: ReportCaller): Promise<ReportResult> {
        const def = await this.authorize(key, caller);
        const params = def.params.parse(rawParams ?? {});
        const read = () => def.run(params, this.context());
        const body = def.snapshot ? await this.snapshot(read) : await read();
        if (body.rows.length > this.maxRows) throw reportTooLarge(body.rows.length, this.maxRows);       // backstop: the high-volume reports refuse earlier, at the query boundary
        return { key: def.key, title: def.title, generatedAt: this.now().toISOString(), params, ...body };
    }

    /* The same report as a downloadable file. Exporting is its own permission. */
    async export(key: string, rawParams: unknown, caller: ReportCaller): Promise<{ filename: string; contentType: string; body: string }> {
        if (!caller.can("finance.reports.export")) throw new PermissionDeniedError("finance.reports.export");
        const r = await this.run(key, rawParams, caller);
        const stamp = String((r.params as any).to ?? (r.params as any).asOf ?? r.generatedAt.slice(0, 10));
        return { filename: `${r.key}-${stamp}.csv`, contentType: "text/csv; charset=utf-8", body: toCsv(r) };
    }
}
