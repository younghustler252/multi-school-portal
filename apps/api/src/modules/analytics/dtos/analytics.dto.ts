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
