import { AppError } from "../../../shared/errors/domain.errors";

export type ColumnType = "text" | "money" | "date" | "number";
export interface ReportColumn { key: string; label: string; type: ColumnType }
export type Cell = string | number | boolean | null;
export type ReportRow = Record<string, Cell>;

/* What every report returns: one table the screen can draw and the export can write, plus a summary of the headline numbers.
   Money cells are whole kobo (a number, or a digit string when too large for one). */
export interface ReportBody { columns: ReportColumn[]; rows: ReportRow[]; summary: Record<string, unknown> }
export interface ReportResult extends ReportBody { key: string; title: string; generatedAt: string; params: Record<string, unknown> }

export const MAX_REPORT_ROWS = 50_000;

/** The one refusal for a report that would be too large (REM-059): raised at the query boundary BEFORE the rows are loaded, and again as a backstop after any report is built. */
export const reportTooLarge = (rows: number, max: number = MAX_REPORT_ROWS) => new AppError(
    `This report has ${rows} rows, which is more than can be shown at once. Narrow the dates or choose one account`, 400, true, "REPORT_TOO_LARGE", { rows, max });
