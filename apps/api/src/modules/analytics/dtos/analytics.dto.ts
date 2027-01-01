import { z } from "zod";
import { isLocalDate } from "../domain/time-zone";

/*
| ANALYTICS QUERY SHAPES. Dates are school-local calendar days written YYYY-MM-DD, `to` exclusive.
| `schoolId` is never accepted: the school is the one the host resolved. A branch id only narrows what the caller may already see.
| (Date relationships, plan limits and "not in the future" are checked by resolveRange, which needs the school's clock and plan.)
*/
const localDate = z.string().refine(isLocalDate, { message: "Must be a real date written YYYY-MM-DD" });

export const AnalyticsRangeQuery = z.object({
    from:        localDate.optional(),
    to:          localDate.optional(),
    granularity: z.enum(["day", "week", "month"]).optional(),
    weekStart:   z.enum(["monday", "sunday", "saturday"]).optional(),
    branchId:    z.string().uuid().optional(),
});
export type AnalyticsRangeQueryType = z.infer<typeof AnalyticsRangeQuery>;

const uuid = z.string().uuid();

/** Academics follow the school's academic calendar (a term), not a date range. Omit `termId` for the current term. */
export const AnalyticsAcademicsQuery = z.object({
    termId:    uuid.optional(),
    branchId:  uuid.optional(),
    classId:   uuid.optional(),
    subjectId: uuid.optional(),
});
export type AnalyticsAcademicsQueryType = z.infer<typeof AnalyticsAcademicsQuery>;

/** Finance analytics is school-wide in the first release, so there is no branch filter: an unknown field is refused rather than ignored. */
export const AnalyticsFinanceQuery = z.object({
    from:        localDate.optional(),
    to:          localDate.optional(),
    granularity: z.enum(["day", "week", "month"]).optional(),
    weekStart:   z.enum(["monday", "sunday", "saturday"]).optional(),
}).strict();
export type AnalyticsFinanceQueryType = z.infer<typeof AnalyticsFinanceQuery>;

/** One export query for every export key; each key uses the fields it needs (dates for trends and finance, term and filters for academics). */
export const AnalyticsExportQuery = z.object({
    from:        localDate.optional(),
    to:          localDate.optional(),
    granularity: z.enum(["day", "week", "month"]).optional(),
    weekStart:   z.enum(["monday", "sunday", "saturday"]).optional(),
    branchId:    uuid.optional(),
    termId:      uuid.optional(),
    classId:     uuid.optional(),
    subjectId:   uuid.optional(),
});
export type AnalyticsExportQueryType = z.infer<typeof AnalyticsExportQuery>;
