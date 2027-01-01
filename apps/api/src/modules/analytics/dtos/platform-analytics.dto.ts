import { z } from "zod";
import { isLocalDate } from "../domain/time-zone";

const localDate = z.string().refine(isLocalDate, { message: "must be a real date written YYYY-MM-DD" });

/*
| Query for the S3 platform metric routes. STRICT: an unknown key is refused (never ignored). In particular there is no schoolId,
| no school filter, no `include` (tenant sections are S5), no free text and no pagination: the response is aggregate-only.
*/
export const PlatformAnalyticsQuery = z.object({
    from:        localDate.optional(),
    to:          localDate.optional(),
    granularity: z.enum(["day", "week", "month"]).optional(),
    weekStart:   z.enum(["monday", "sunday", "saturday"]).optional(),
}).strict();
export type PlatformAnalyticsQueryType = z.infer<typeof PlatformAnalyticsQuery>;
