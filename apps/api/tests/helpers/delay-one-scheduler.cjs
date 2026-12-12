// Preload for worker-process.test.ts: holds ONE scheduler registration open (the queue named in DELAY_SCHEDULER_QUEUE) for DELAY_SCHEDULER_MS
// before it really talks to Redis, and prints markers so the test can see exactly when it began and when its Redis call completed.
// It also reports any registration that reaches Redis after the queue was closed. Everything else is the real queue, worker and scheduler.
const { Queue } = require("bullmq");
const original = Queue.prototype.upsertJobScheduler;
const close = Queue.prototype.close;
const closed = new WeakSet();
Queue.prototype.close = function (...args) { closed.add(this); return close.apply(this, args); };
Queue.prototype.upsertJobScheduler = async function (...args) {
    if (this.name !== process.env.DELAY_SCHEDULER_QUEUE) return original.apply(this, args);
    console.log(`SCHEDULER_HELD ${this.name}`);
    await new Promise(r => setTimeout(r, Number(process.env.DELAY_SCHEDULER_MS || 1500)));
    if (closed.has(this)) console.log(`LATE_USE_AFTER_CLOSE ${this.name}`);
    const result = await original.apply(this, args);
    console.log(`SCHEDULER_DONE ${this.name}`);
    return result;
};
