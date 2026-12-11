// Child process for connection-budget.test.ts. Runs the real initWorkers(), but BullMQ's Worker is replaced by a
// recorder, so no job can be processed and the test can see which workers were created before start-up failed.
const Module = require("node:module");

const workers = [];
class RecordingWorker {
    constructor(name, _processor, options) { workers.push({ name, concurrency: options?.concurrency }); }
    on() { return this; }
}

const load = Module._load;
Module._load = function (request, ...rest) {
    const loaded = load.call(this, request, ...rest);
    return request === "bullmq" ? { ...loaded, Worker: RecordingWorker } : loaded;
};

let error = null;
try {
    require("../../src/infrastructure/jobs/index.ts").initWorkers();
} catch (e) {
    error = e.message;
}
process.stdout.write(`\nRESULT=${JSON.stringify({ error, workers })}\n`, () => process.exit(0));   // queues hold Redis open
