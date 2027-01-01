import type { Queue } from "bullmq";
import { redisConnection } from "../connection";
import { createQueue } from "../lifecycle/resource-registry";
import type { DocumentJob } from "../../../modules/report-cards/services/report-document.service";

/*
| INDIVIDUAL REPORT PDF QUEUE (R2.4 W3/W4). Separate from the class-PDF and export queues, so a big export can never sit in front of a family's single download.
| One job per document (id derived on the server, see documentJobId). A repeat request for a document that already has a live job shares it; a finished record is
| removed and the job added again (BullMQ would otherwise ignore the id). Attempts are bounded; the per-school queued, active and rate caps are enforced by the service.
*/
export const REPORT_DOCUMENT_QUEUE_NAME = "report-card-document";
export const reportDocumentQueue = createQueue<DocumentJob>(REPORT_DOCUMENT_QUEUE_NAME, { connection: redisConnection });
const LIVE = new Set(["waiting", "active", "delayed", "prioritized", "waiting-children"]);

export const reportDocumentJobOptions = () => ({ attempts: Number(process.env.REPORT_DOCUMENT_JOB_ATTEMPTS ?? 3) || 3, backoff: { type: "exponential" as const, delay: 5_000 }, removeOnComplete: { age: 3600, count: 500 }, removeOnFail: { age: 24 * 3600, count: 500 } });

export async function enqueueReportDocument(jobId: string, data: DocumentJob, queue: Queue<DocumentJob> = reportDocumentQueue): Promise<"added" | "existing" | "replaced"> {
	const current = await queue.getJob(jobId);
	let replaced = false;
	if (current) {
		const state = await current.getState();
		if (LIVE.has(state)) return "existing";
		if (state === "completed" || state === "failed") { try { await current.remove(); replaced = true; } catch { return "existing"; } }
	}
	await queue.add("render", data, { jobId, ...reportDocumentJobOptions() });
	return replaced ? "replaced" : "added";
}
