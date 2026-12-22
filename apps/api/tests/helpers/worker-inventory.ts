/* What the worker process can run at the same time, READ FROM THE WORKER FILES (not typed in), so documents and tests that quote these numbers cannot drift from the code.
   Every file in src/infrastructure/jobs/workers declares its BullMQ concurrency either as a number or, for provisioning, through PROVISION_JOB_CONCURRENCY. */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface WorkerEntry { file: string; concurrency: number; isSweep: boolean; /** Provisioning builds schemas through its own plain pools (R0.5 extraConnections), not the managed tenant pools. */ usesManagedTenantPools: boolean; /** Reads only the PUBLIC database (explicit `@public-database-only` marker in the worker file): it takes no tenant pool, but it still counts as a job that can run at once. */ publicOnly: boolean }

const SWEEP_FILES = ["automation.worker.ts", "audit-outbox.worker.ts", "ledger-integrity.worker.ts"];

export function workerInventory(root = process.cwd()): WorkerEntry[] {
    const dir = join(root, "src/infrastructure/jobs/workers");
    const provision = readFileSync(join(root, "src/infrastructure/database/prisma/pool/unmanaged-pool.ts"), "utf8").match(/PROVISION_JOB_CONCURRENCY\s*=\s*(\d+)/);
    if (!provision) throw new Error("PROVISION_JOB_CONCURRENCY not found");
    return readdirSync(dir).filter(f => f.endsWith(".ts") && /new Worker\b|createWorker\b/.test(readFileSync(join(dir, f), "utf8"))).sort().map(file => {
        const src = readFileSync(join(dir, file), "utf8");
        const m = src.match(/concurrency:\s*(\d+|PROVISION_JOB_CONCURRENCY)\b/);
        if (!m) throw new Error(`${file}: no concurrency declared`);
        const concurrency = m[1] === "PROVISION_JOB_CONCURRENCY" ? parseInt(provision[1], 10) : parseInt(m[1], 10);
        return { file, concurrency, isSweep: SWEEP_FILES.includes(file), usesManagedTenantPools: !/unmanaged-pool|@public-database-only/.test(src), publicOnly: /@public-database-only/.test(src) };
    });
}

/** The numbers the design document quotes. */
export function workerArithmetic(root = process.cwd()) {
    const all = workerInventory(root);
    const sum = (xs: WorkerEntry[]) => xs.reduce((n, e) => n + e.concurrency, 0);
    const nonSweep = all.filter(e => !e.isSweep);
    const competing = nonSweep.filter(e => e.usesManagedTenantPools);
    return { all, totalAtOnce: sum(all), sweepsAtOnce: sum(all.filter(e => e.isSweep)), nonSweepAtOnce: sum(nonSweep), provisioningAtOnce: sum(nonSweep.filter(e => !e.usesManagedTenantPools && !e.publicOnly)), publicOnlyAtOnce: sum(nonSweep.filter(e => e.publicOnly)), competingAtOnce: sum(competing), competing };
}
