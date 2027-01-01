import type { Queue } from "bullmq";
import { createQueue } from "../lifecycle/resource-registry";
import { redisConnection } from "../connection";
import { classPdfJobOptions, classPdfSettings, type ClassPdfQueueSettings } from "./class-pdf.settings";

/*
|--------------------------------------------------------------------------
| CLASS PDF QUEUE
| One job per (school, term, class, template, include) whose PDF is not cached yet. Rendering a whole class can take
| long enough to outrun an HTTP/gateway timeout, so the route only ever renders synchronously on a CACHE HIT; a miss
| enqueues here and answers 202 with a job id to poll. The worker re-gathers the cards itself (never trusts stale
| data passed in the job) and writes the PDF into the same cache the route reads from, so once the job completes the
| ORIGINAL route call (repeated, or polled by the client) is a cache hit.
| Job id = rcpdf- + SHA-256 of the complete scope (school, tenant, term, class, effective template, include mode, content
| hash), so two people asking for the exact same thing at the same moment share one job, and no two schools ever do.
|--------------------------------------------------------------------------
*/
export interface ClassPdfJob {
    schoolId:     string;
    tenantSchema: string;
    termId:       string;
    classId:      string;
    template?:    string;
    include:      "published" | "all";
}

export const CLASS_PDF_QUEUE_NAME = "report-card-class-pdf";
export const classPdfQueue = createQueue<ClassPdfJob>(CLASS_PDF_QUEUE_NAME, { connection: redisConnection });

const LIVE_STATES = new Set(["waiting", "active", "delayed", "prioritized", "waiting-children"]);

export type EnqueueOutcome = "added" | "existing" | "replaced";

/*
| One job per exact scope (the S1 id). Re-requesting a scope:
|   - a job that is waiting, active or delayed is left alone, so duplicate requests share it ("existing");
|   - a completed or failed record is removed and the job added again ("replaced"), because BullMQ ignores an add for an id it still retains;
|   - an active job is locked, BullMQ refuses to remove it, and then the live job is kept ("existing").
| Two requests racing on the same finished record can each try the removal; at most one job exists afterwards and an active one is never removed.
*/
export async function enqueueClassPdf(
    jobId: string,
    data: ClassPdfJob,
    queue: Queue<ClassPdfJob> = classPdfQueue,
    settings: ClassPdfQueueSettings = classPdfSettings,
): Promise<EnqueueOutcome> {
    let replaced = false;
    const current = await queue.getJob(jobId);
    if (current) {
        const state = await current.getState();
        if (LIVE_STATES.has(state)) return "existing";
        if (state === "completed" || state === "failed") {
            try { await current.remove(); replaced = true; } catch { return "existing"; }
        }
    }
    await queue.add("render", data, { jobId, ...classPdfJobOptions(settings) });
    return replaced ? "replaced" : "added";
}

/*
| Bounded cleanup of finished job records by age, at most `cleanupLimit` jobs per pass across both kinds. BullMQ's clean only ever looks at the
| given finished state, so waiting, delayed and active (locked) jobs are never touched. Retention by count is applied by BullMQ itself (removeOnComplete/removeOnFail).
*/
export async function cleanClassPdfJobs(
    queue: Queue<ClassPdfJob> = classPdfQueue,
    settings: ClassPdfQueueSettings = classPdfSettings,
): Promise<{ completed: number; failed: number }> {
    const completed = await queue.clean(settings.completedRetentionAgeSeconds * 1000, settings.cleanupLimit, "completed");
    const room = settings.cleanupLimit - completed.length;
    const failed = room > 0 ? await queue.clean(settings.failedRetentionAgeSeconds * 1000, room, "failed") : [];
    return { completed: completed.length, failed: failed.length };
}
