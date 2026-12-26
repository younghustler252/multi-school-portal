/*
| A harness worker child with a fake job body (no browser, database or storage) and short lock/stall settings, for tests.
|   args: <queueName> <jobMs>
*/
import { serveWorker } from "../../../scripts/s3-measure/child";
import { CLASS_PDF_QUEUE_DEFAULTS } from "../../../src/infrastructure/jobs/queues/class-pdf.settings";

const [queueName, jobMs] = process.argv.slice(2);

void (async () => {
	const { redisConnection } = await import("../../../src/infrastructure/jobs/connection");
	serveWorker({
		queueName, connection: redisConnection, closeBrowser: async () => undefined,
		settings: { ...CLASS_PDF_QUEUE_DEFAULTS, lockDurationMs: 1500, stalledIntervalMs: 500, maxStalledCount: 1 },
		runJob: async () => {
			await new Promise(r => setTimeout(r, Number(jobMs)));
			return { gatherPlanMs: 1, cacheReadMs: 2, renderMs: 3, cacheWriteMs: 4, cacheEvictMs: 5, pdfBytes: 6, rendered: true };
		},
	});
})();
