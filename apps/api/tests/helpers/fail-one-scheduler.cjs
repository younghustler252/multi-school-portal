// Preload for worker-process.test.ts: makes ONE scheduler registration fail (the queue named in FAIL_SCHEDULER_QUEUE) so the test can watch a real
// worker process refuse to start. Nothing else is changed: every other queue, worker and scheduler is the real one.
const { Queue } = require("bullmq");
const original = Queue.prototype.upsertJobScheduler;
Queue.prototype.upsertJobScheduler = function (...args) {
    if (this.name === process.env.FAIL_SCHEDULER_QUEUE) return Promise.reject(new Error(`injected scheduler failure for "${this.name}"`));
    return original.apply(this, args);
};
