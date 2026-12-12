import { getDatabasePoolMetrics } from "../../database/prisma/prisma.client";

/*
|--------------------------------------------------------------------------
| SWEEP BACKPRESSURE (R0.6)
| Before a sweep starts another school it asks "is the database already squeezed?". The answer comes from the R0.5 pool
| manager: someone is waiting for a tenant-pool slot, or for a connection inside a pool. While that is true the sweep does
| not start more work. It waits in short, growing steps up to a maximum, and then goes ahead anyway (a sweep must always make
| progress; the gate and R0.5 still bound what it can do). Aggregate numbers only, nothing about any school.
|--------------------------------------------------------------------------
*/
export interface PressureReading { capacityWaiters: number; connectionsWaiting: number }
export type PressureProbe = () => PressureReading;

export const poolPressure: PressureProbe = () => {
    const t = getDatabasePoolMetrics().tenant;
    return { capacityWaiters: t.capacityWaiters, connectionsWaiting: t.connections.waiting };
};

export const isSqueezed = (r: PressureReading): boolean => r.capacityWaiters > 0 || r.connectionsWaiting > 0;

export interface ReliefResult { waitedMs: number; timedOut: boolean }

export async function waitForRelief(
    probe: PressureProbe, maxWaitMs: number,
    sleep: (ms: number) => Promise<void> = ms => new Promise(r => setTimeout(r, ms)),
    now: () => number = Date.now,
): Promise<ReliefResult> {
    if (!isSqueezed(probe())) return { waitedMs: 0, timedOut: false };
    const started = now();
    let step = 25;
    while (now() - started < maxWaitMs) {
        await sleep(Math.min(step, Math.max(1, maxWaitMs - (now() - started))));
        step = Math.min(step * 2, 500);
        if (!isSqueezed(probe())) return { waitedMs: now() - started, timedOut: false };
    }
    return { waitedMs: now() - started, timedOut: true };
}
