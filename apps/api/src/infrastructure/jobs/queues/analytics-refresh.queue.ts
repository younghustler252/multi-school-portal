import { createQueue } from "../lifecycle/resource-registry";
import { redisConnection } from "../connection";
import { REFRESH_QUEUE_NAME, REFRESH_SCHEDULER_ID, REFRESH_TIME_ZONE } from "../../../modules/analytics/refresh/refresh.config";

/*
| ANALYTICS REFRESH QUEUE (R5.2 S6.3): one repeating sweep every 15 minutes (minute 2, 17, 32, 47, Africa/Lagos) on the EXISTING worker.
| The job payload is EMPTY by design: no school id, schema name, person id or row value ever enters Redis. The worker resolves the
| candidate schools itself, inside the trusted process. attempts = 1: the retry IS the next sweep (no retry storm under pressure).
| There is no manual-refresh job, endpoint or script. Overlap protection is the DATABASE lease, not Redis.
*/
export const analyticsRefreshQueue = createQueue(REFRESH_QUEUE_NAME, { connection: redisConnection });

export async function scheduleAnalyticsRefresh(): Promise<void> {
    await analyticsRefreshQueue.upsertJobScheduler(
        REFRESH_SCHEDULER_ID,
        { pattern: "2,17,32,47 * * * *", tz: REFRESH_TIME_ZONE },         // pattern is a literal on purpose (cron-pattern-boundary test); it equals REFRESH_CRON
        { name: "sweep", data: {}, opts: { removeOnComplete: 20, removeOnFail: 50, attempts: 1 } },
    );
}
