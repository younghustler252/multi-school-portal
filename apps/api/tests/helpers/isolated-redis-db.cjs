// Preload for worker-process.test.ts: every ioredis connection of the spawned worker (shared, duplicated by BullMQ, rate limiter) uses the
// logical database in WORKER_TEST_REDIS_DB. Test files run in parallel against one Redis; without this the real worker consumes the jobs
// other files enqueue for their disposable schemas, and a job finishing during teardown logs "Connection is closed".
const { Redis } = require("ioredis");
const parse = Redis.prototype.parseOptions;
Redis.prototype.parseOptions = function (...args) {
    parse.apply(this, args);
    this.options.db = Number(process.env.WORKER_TEST_REDIS_DB);
};
