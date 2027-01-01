import { AppError } from "../../../shared/errors/domain.errors";

/*
| ANALYTICS ERRORS. Stable codes: clients branch on `code`, never on the message.
| Limit errors carry only the limit that applies (safe to show), never other schools' or plans' values.
| FEATURE_NOT_AVAILABLE and PERMISSION_DENIED are the existing shared errors and are not redefined here.
*/
export const analyticsErrors = {
    invalidRange:   (reason: string, details: Record<string, unknown> = {}) =>
        new AppError(reason, 400, true, "ANALYTICS_INVALID_RANGE", { reason, ...details }),
    lookbackExceeded: (limitDays: number | null, earliestFrom: string) =>
        new AppError(`Your plan allows reports starting no earlier than ${earliestFrom}. Choose a later start date or upgrade your plan.`, 403, true,
            "ANALYTICS_LOOKBACK_EXCEEDED", { limitDays, earliestFrom }),
    rangeTooLarge:  (limitDays: number | null, requestedDays: number) =>
        new AppError(`Your plan allows a report to cover at most ${limitDays ?? 0} days. Choose a shorter range or upgrade your plan.`, 403, true,
            "ANALYTICS_RANGE_TOO_LARGE", { limitDays, requestedDays }),
    tooManyBuckets: (max: number, requested: number) =>
        new AppError(`That grouping would produce ${requested} points; the most allowed is ${max}. Use a coarser grouping.`, 400, true,
            "ANALYTICS_TOO_MANY_BUCKETS", { max, requested }),
    branchForbidden: () =>
        new AppError("You do not have access to that branch.", 403, true, "ANALYTICS_BRANCH_FORBIDDEN"),
    exportRowsExceeded: (limitRows: number | null, rows: number) =>
        new AppError(`This export has ${rows} rows; your plan allows ${limitRows ?? 0}. Narrow the filters or upgrade your plan.`, 403, true,
            "ANALYTICS_EXPORT_ROWS_EXCEEDED", { limitRows, rows }),
    exportUnavailable: (reason: string) =>
        new AppError("This export cannot be produced completely for the chosen period, so no file was made. Choose a shorter period or a coarser grouping.", 422, true,
            "ANALYTICS_EXPORT_UNAVAILABLE", { reason }),
};
