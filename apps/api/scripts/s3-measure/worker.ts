import { Queue, Worker, type Job } from "bullmq";
import { classPdfJobOptions, classPdfWorkerOptions, type ClassPdfQueueSettings } from "../../src/infrastructure/jobs/queues/class-pdf.settings";
import type { JobResult, PhaseTimings } from "./types";

/*
| The harness drives the REAL class-PDF job body (ClassPdfJobRunner inside the school's TenantContext, the same render and cache code) through a
| REAL BullMQ queue and worker built with the SAME S2 job and worker options. The only difference is the queue name: it is unique to one harness
| run, so a staging worker never picks harness jobs up and the harness never touches jobs on the real "report-card-class-pdf" queue. This module
| deliberately does not import class-pdf.queue or class-pdf.worker (a test enforces it), because those create the real queue and worker.
*/
export const HARNESS_QUEUE_PREFIX = "s3h-";
export const REAL_CLASS_PDF_QUEUE_NAME = "report-card-class-pdf";

export function isolatedQueueName(runId: string): string {
	if (!/^[a-z0-9]{6,32}$/.test(runId)) throw new Error("runId must be 6-32 lowercase letters and digits");
	return `${HARNESS_QUEUE_PREFIX}${runId}-class-pdf`;
}

export type RunJob = (data: import("../../src/infrastructure/jobs/queues/class-pdf.queue").ClassPdfJob) => Promise<PhaseTimings>;
type Data = Parameters<RunJob>[0];

export function createHarnessQueue(name: string, connection: unknown): Queue<Data> {
	if (!name.startsWith(HARNESS_QUEUE_PREFIX) || name === REAL_CLASS_PDF_QUEUE_NAME) throw new Error(`refusing queue "${name}": harness queues must start with ${HARNESS_QUEUE_PREFIX}`);
	return new Queue<Data>(name, { connection: connection as never });
}

export function createHarnessWorker(name: string, connection: unknown, runJob: RunJob, settings?: ClassPdfQueueSettings, onActive?: (jobId: string) => void): Worker<Data, JobResult> {
	if (!name.startsWith(HARNESS_QUEUE_PREFIX) || name === REAL_CLASS_PDF_QUEUE_NAME) throw new Error(`refusing queue "${name}": harness queues must start with ${HARNESS_QUEUE_PREFIX}`);
	const worker = new Worker<Data, JobResult>(name, async (job: Job<Data>) => {
		onActive?.(String(job.id));
		const startedAtMs = Date.now();
		const phases = await runJob(job.data);
		return { startedAtMs, finishedAtMs: Date.now(), attemptsMade: job.attemptsMade, phases };
	}, { connection: connection as never, ...classPdfWorkerOptions(settings) });
	worker.on("error", err => console.error("harness worker error:", err.message));
	return worker;
}

export const harnessJobOptions = (settings?: ClassPdfQueueSettings) => classPdfJobOptions(settings);
