import { DelayedError, type Job } from "bullmq";
import * as Sentry from "@sentry/node";
import { redisConnection } from "../connection";
import { createWorker } from "../lifecycle/resource-registry";
import { REPORT_DOCUMENT_QUEUE_NAME } from "../queues/report-document.queue";
import type { DocumentJob, ReportDocumentService } from "../../../modules/report-cards/services/report-document.service";
import { TenantContext } from "../../database/prisma/tenant.context";
import { container } from "../../../container";

/*
| INDIVIDUAL REPORT PDF WORKER. Renders one document inside the school's own database context. Concurrency is configurable (REPORT_DOCUMENT_WORKER_CONCURRENCY,
| default 1: the shared browser pool already limits pages). When the school's active cap is full the job is delayed, not failed.
*/
export const reportDocumentWorker = createWorker<DocumentJob>(
	REPORT_DOCUMENT_QUEUE_NAME,
	async (job: Job<DocumentJob>, token?: string) => {
		const { schoolId, tenantSchema, documentId } = job.data;
		const outcome = await TenantContext.run({ tenantSchema, schoolId }, () => container.createScope().resolve<ReportDocumentService>("reportDocumentService").run(schoolId, documentId));
		if (outcome === "deferred") { await job.moveToDelayed(Date.now() + 10_000, token); throw new DelayedError(); }
	},
	{ connection: redisConnection, concurrency: Number(process.env.REPORT_DOCUMENT_WORKER_CONCURRENCY ?? 1) || 1 },
);
reportDocumentWorker.on("failed", (job, err) => {
	if (job && job.attemptsMade >= (job.opts.attempts ?? 1)) Sentry.captureException(err, { extra: { jobId: job.id } });
});
reportDocumentWorker.on("error", err => console.error("❌ Report document worker error:", err.message));
