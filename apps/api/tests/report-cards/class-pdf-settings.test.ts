import test from "node:test";
import assert from "node:assert/strict";
import { CLASS_PDF_QUEUE_DEFAULTS, classPdfJobOptions, classPdfWorkerOptions, loadClassPdfQueueSettings } from "../../src/infrastructure/jobs/queues/class-pdf.settings";

test("the provisional D6 values are exactly the approved ones", () => {
	assert.deepEqual({ ...CLASS_PDF_QUEUE_DEFAULTS }, {
		attempts: 2, backoffDelayMs: 5000, failedRetentionAgeSeconds: 86400, failedRetentionCount: 500, completedRetentionAgeSeconds: 3600,
		completedRetentionCount: 500, lockDurationMs: 30000, stalledIntervalMs: 30000, maxStalledCount: 1, cleanupLimit: 100,
	});
	assert.deepEqual(loadClassPdfQueueSettings({}), { ...CLASS_PDF_QUEUE_DEFAULTS });
});

test("job and worker options carry the settings (retention by age AND count, lock and stall recovery)", () => {
	const j = classPdfJobOptions(loadClassPdfQueueSettings({}));
	assert.equal(j.attempts, 2);
	assert.deepEqual(j.backoff, { type: "exponential", delay: 5000 });
	assert.deepEqual(j.removeOnComplete, { age: 3600, count: 500 });
	assert.deepEqual(j.removeOnFail, { age: 86400, count: 500 });
	assert.deepEqual(classPdfWorkerOptions(loadClassPdfQueueSettings({})), { concurrency: 1, lockDuration: 30000, stalledInterval: 30000, maxStalledCount: 1 });
});

test("every setting can be overridden from the environment, and a bad value is refused", () => {
	const s = loadClassPdfQueueSettings({ CLASS_PDF_ATTEMPTS: "3", CLASS_PDF_LOCK_DURATION_MS: "45000", CLASS_PDF_CLEANUP_LIMIT: "50", CLASS_PDF_COMPLETED_RETENTION_SECONDS: "120" });
	assert.equal(s.attempts, 3); assert.equal(s.lockDurationMs, 45000); assert.equal(s.cleanupLimit, 50); assert.equal(s.completedRetentionAgeSeconds, 120);
	assert.equal(s.failedRetentionCount, 500, "untouched values keep their default");
	for (const bad of ["0", "-1", "1.5", "abc"]) assert.throws(() => loadClassPdfQueueSettings({ CLASS_PDF_ATTEMPTS: bad }), /CLASS_PDF_ATTEMPTS/);
});
