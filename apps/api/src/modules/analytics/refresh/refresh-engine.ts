import type { RefreshOutcome, RefreshTrigger } from "../read-model/read-model.constants";
import { toStoredFailure } from "./refresh.failures";
import { type RefreshLimits } from "./refresh.config";
import { MixedDefinitionVersionsError, runDefinitionVersion } from "./refresh.slots";
import type { PressureProbe, RefreshStore, RunControl, RunCounts, SchoolMetricsReader, TenantCandidate, TenantPopulationSource } from "./refresh.ports";
import type { RefreshSignals } from "./refresh.signals";

/*
|--------------------------------------------------------------------------
| BOUNDED REFRESH ENGINE (R5.2 S6.3). Pure: every effect goes through a port, so it runs against fakes without a database.
|
| One sweep:
|   1. disabled?            -> skip (no run row).
|   2. definition version   -> the registry must hold ONE version (refuse otherwise; see runDefinitionVersion).
|   3. lease                -> an unfinished AnalyticsRefreshRun row younger than the TTL means another sweep is running: skip.
|                              An expired one (worker died) is closed as `aborted` first. The lease lives in the database, so a Redis
|                              reset or a second worker cannot start an overlapping sweep.
|   4. candidates           -> platform School table only (active + suspended, not deleted). Unprovisioned candidates are COUNTED as
|                              not provisioned (never dropped, never zero-filled). Rows of every school that is not a provisioned
|                              candidate are deleted now (deactivated / released / schema lost): removal within one sweep interval.
|   5. schools, ONE AT A TIME (K = 1), oldest attempt first (the persisted lastAttemptAt IS the checkpoint: a restart resumes where the
|      last sweep left off and never starves a school): control check -> deadline -> lease validity -> pressure gate -> read -> store.
|   6. close the run       -> complete iff every candidate was read; partial if some were unreadable / not provisioned / not reached
|                              (deadline); aborted on disable, sustained pressure, lost lease or an internal error.
|   7. housekeeping        -> superseded versions (complete runs only) and run summaries older than the retention window.
|
| asOf: the instant the school's reads FINISHED. The S6.2 statements run one after another at READ COMMITTED, so this is NOT a
| point-in-time snapshot of the school; the figures of one school may straddle a few milliseconds of writes. Nothing claims otherwise.
|
| Failure handling: no in-run retry. The retry is the next sweep (15 minutes), which keeps the retry count at one per interval and adds
| no load during pressure; the failed school's last good value is retained and ages toward stale / hard-stale.
|--------------------------------------------------------------------------
*/
export type StopReason = "none" | "deadline" | "disabled" | "pressure" | "lease_lost" | "population_unreadable" | "internal_error";

export interface RefreshSummary {
    status: "ran" | "skipped";
    skipReason?: "disabled" | "lease_held" | "mixed_definition_versions";
    outcome?: RefreshOutcome;
    stopReason?: StopReason;
    counts?: RunCounts;
    notAttemptedSchools?: number;
}

export interface RefreshEngineDeps {
    store: RefreshStore;
    population: TenantPopulationSource;
    reader: SchoolMetricsReader;
    pressure: PressureProbe;
    control: RunControl;
    signals: RefreshSignals;
    limits: RefreshLimits;
    clock?: () => number;
    sleep?: (ms: number) => Promise<void>;
}

const emptyCounts = (): RunCounts => ({
    candidateSchools: 0, readSchools: 0, notProvisionedSchools: 0, unreadableSchools: 0,
    unreadableTimeout: 0, unreadablePoolCapacity: 0, unreadableSchemaError: 0, unreadableConnection: 0, unreadableUnknown: 0,
});
const REASON_COUNTER = {
    timeout: "unreadableTimeout", pool_capacity: "unreadablePoolCapacity", schema_error: "unreadableSchemaError",
    connection_error: "unreadableConnection", unknown: "unreadableUnknown",
} as const;

export async function runRefresh(deps: RefreshEngineDeps, options: { trigger: RefreshTrigger; queueLagMs?: number } = { trigger: "schedule" }): Promise<RefreshSummary> {
    const { store, population, reader, pressure, control, signals, limits } = deps;
    const clock = deps.clock ?? Date.now;
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
    const startedMs = clock();
    const lag = options.queueLagMs !== undefined ? { queueLagMs: options.queueLagMs } : {};

    if (!(await control.enabled())) { signals.emit("run_skipped", { reason: "disabled", ...lag }); return { status: "skipped", skipReason: "disabled" }; }

    let version: number;
    try { version = runDefinitionVersion(); }
    catch (e) {
        if (!(e instanceof MixedDefinitionVersionsError)) throw e;
        signals.emit("run_skipped", { reason: "mixed_definition_versions", ...lag });
        return { status: "skipped", skipReason: "mixed_definition_versions" };
    }

    const lease = await store.acquireLease({ definitionVersion: version, trigger: options.trigger, now: new Date(startedMs), leaseTtlMs: limits.leaseTtlMs });
    if (lease.status === "held") { signals.emit("run_skipped", { reason: "lease_held", ...lag }); return { status: "skipped", skipReason: "lease_held" }; }
    const runId = lease.runId;
    signals.emit("run_started", { trigger: options.trigger, definitionVersion: version, expiredLeasesRecovered: lease.expiredLeasesRecovered, ...lag });

    const counts = emptyCounts();
    let stop: StopReason = "none";
    let notAttempted = 0, pauses = 0, pausedMs = 0, degraded = false, rowsRemoved = 0;
    const runDeadline = startedMs + limits.runDeadlineMs;
    const leaseEnds = startedMs + limits.leaseTtlMs;

    try {
        let candidates: TenantCandidate[];
        try { candidates = await population.listCandidates({ timeoutMs: limits.populationTimeoutMs }); }
        catch { candidates = []; stop = "population_unreadable"; }

        if (stop === "none") {
            counts.candidateSchools = candidates.length;
            const provisioned = candidates.filter(c => c.provisioned);
            counts.notProvisionedSchools = candidates.length - provisioned.length;
            rowsRemoved = await store.removeRowsOutsideProvisioned(provisioned.map(c => c.id));

            const attempts = await store.oldestAttempts(provisioned.map(c => c.id));
            const order = [...provisioned].sort((a, b) => (attempts.get(a.id) ?? -1) - (attempts.get(b.id) ?? -1) || (a.id < b.id ? -1 : 1));

            let index = 0;
            for (; index < order.length; index++) {
                if (!(await control.enabled())) { stop = "disabled"; break; }
                if (clock() >= runDeadline) { stop = "deadline"; break; }
                if (clock() >= leaseEnds) { stop = "lease_lost"; break; }

                // Pressure gate (new behaviour; the aggregator has none): pause, re-sample, bounded; sustained pressure aborts the run.
                let pausedForSchool = 0;
                const under = () => { const s = pressure.sample(); return s.capacityWaiters > 0 || s.connectionsWaiting > 0; };
                while (under() && pausedForSchool < limits.maxPauseMsPerSchool && pausedMs < limits.maxTotalPauseMs) {
                    if (!degraded) { degraded = true; signals.emit("pressure_degraded", { ...pressure.sample(), degraded: true }); }
                    await sleep(limits.pressurePauseMs); pauses++; pausedForSchool += limits.pressurePauseMs; pausedMs += limits.pressurePauseMs;
                }
                if (under()) { stop = "pressure"; break; }

                const school = order[index];
                const attemptAt = clock();
                try {
                    const values = await reader.read(school, { perSchoolTimeoutMs: limits.perSchoolTimeoutMs, deadlineAt: runDeadline });
                    for (const v of values) if (v.definitionVersion !== version) throw new MixedDefinitionVersionsError();
                    await store.saveRead({ runId, schoolId: school.id, asOf: new Date(clock()), values });
                    counts.readSchools++;
                } catch (error) {
                    const reason = toStoredFailure(error);               // raw error ends here; only the closed word continues
                    counts.unreadableSchools++; counts[REASON_COUNTER[reason] as keyof RunCounts]++;
                    await store.saveFailure({ runId, schoolId: school.id, reason, at: new Date(attemptAt), definitionVersion: version });
                }
            }
            notAttempted = order.length - index;
        }
    } catch {
        stop = "internal_error";
    }

    const unfinished = notAttempted > 0 || counts.unreadableSchools > 0 || counts.notProvisionedSchools > 0;
    let outcome: RefreshOutcome;
    if (stop === "none") outcome = unfinished ? "partial" : "complete";
    else if (stop === "deadline") outcome = "partial";
    else outcome = "aborted";

    const finishedAt = new Date(clock());
    let closed = false;
    try { closed = await store.finishRun({ runId, finishedAt, outcome, counts }); } catch { closed = false; }
    if (!closed && stop === "none") stop = "lease_lost";

    let superseded = 0, purged = 0;
    if (closed && outcome === "complete") { try { superseded = await store.removeSupersededRows(version); } catch { /* housekeeping only */ } }
    if (closed) { try { purged = await store.purgeRunsOlderThan(new Date(clock() - limits.runRetentionDays * 86_400_000)); } catch { /* housekeeping only */ } }

    const s = pressure.sample();
    signals.emit("run_finished", {
        trigger: options.trigger, definitionVersion: version, outcome, stopReason: stop, durationMs: clock() - startedMs, ...counts,
        notAttemptedSchools: notAttempted, pressurePauses: pauses, pressurePausedMs: pausedMs, degraded,
        rowsRemovedForNonCandidates: rowsRemoved, rowsRemovedSuperseded: superseded, runsPurged: purged,
        capacityWaiters: s.capacityWaiters, connectionsWaiting: s.connectionsWaiting, ...lag,
    });
    return { status: "ran", outcome, stopReason: stop, counts, notAttemptedSchools: notAttempted };
}

