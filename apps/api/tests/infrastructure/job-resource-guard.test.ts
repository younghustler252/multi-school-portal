/* R0.7 — no BullMQ Queue/Worker (or QueueEvents/FlowProducer) may be constructed anywhere in src/ except the registry, because anything built
   elsewhere cannot be closed at shutdown. Also pins the inventory: every queue/worker file goes through the registry and every worker file is started
   by initWorkers(). */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const SRC = join(process.cwd(), "src");
const walk = (dir: string): string[] => readdirSync(dir).flatMap(n => { const p = join(dir, n); return statSync(p).isDirectory() ? walk(p) : p.endsWith(".ts") ? [p] : []; });
const files = walk(SRC);
const REGISTRY = join(SRC, "infrastructure/jobs/lifecycle/resource-registry.ts");
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

describe("job resource guard", () => {
    it("`new Queue(`, `new Worker(`, `new QueueEvents(` and `new FlowProducer(` appear only inside the registry", () => {
        const offenders = files.filter(f => f !== REGISTRY).filter(f => /\bnew\s+(Queue|Worker|QueueEvents|QueueScheduler|FlowProducer)\b/.test(strip(readFileSync(f, "utf8")))).map(f => relative(SRC, f));
        assert.deepEqual(offenders, [], "construct queues with createQueue() and workers with createWorker() from jobs/lifecycle/resource-registry so shutdown can close them");
    });
    it("no file outside the registry imports Queue or Worker as a value from bullmq", () => {
        const offenders = files.filter(f => f !== REGISTRY).filter(f => /import\s+\{[^}]*\b(Queue|Worker|QueueEvents|FlowProducer)\b[^}]*\}\s+from\s+["']bullmq["']/.test(strip(readFileSync(f, "utf8")))
            && !/import\s+type\s+\{[^}]*\}\s+from\s+["']bullmq["']/.test(readFileSync(f, "utf8"))).map(f => relative(SRC, f));
        assert.deepEqual(offenders, []);
    });
    it("inventory: 14 queue files and 13 worker files, every one using the registry, and initWorkers() requires every worker file", () => {
        const dir = join(SRC, "infrastructure/jobs");
        const queueFiles  = readdirSync(join(dir, "queues")).filter(f => f.endsWith(".queue.ts"));
        const workerFiles = readdirSync(join(dir, "workers")).filter(f => /worker\.ts$/.test(f));
        assert.equal(queueFiles.length, 14); assert.equal(workerFiles.length, 13);
        for (const f of queueFiles)  assert.match(readFileSync(join(dir, "queues", f), "utf8"),  /createQueue(<[^(]*>)?\(/, f);
        for (const f of workerFiles) assert.match(readFileSync(join(dir, "workers", f), "utf8"), /createWorker(<[^(]*>)?\(/, f);
        const index = readFileSync(join(dir, "index.ts"), "utf8");
        for (const f of workerFiles) assert.ok(index.includes(`./workers/${f.replace(/\.ts$/, "")}`), `${f} is started by initWorkers()`);
    });
    it("worker.ts awaits scheduler initialisation inside the lifecycle's start()", () => {
        const src = strip(readFileSync(join(SRC, "worker.ts"), "utf8"));
        assert.match(src, /await\s+initSchedulers\(\)/);
        assert.match(src, /lifecycle\.start\(/);
        assert.match(src, /process\.exit\(1\)/, "the process-level handler for start-up errors is kept");
    });
});
