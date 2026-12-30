import { STORED_FAILURE_REASONS } from "../read-model/read-model.constants";

/*
| S6.5: the ONLY shape in which the refresh engine reports on itself. Aggregate counts, durations, booleans and a few CLOSED words.
| It cannot carry a school id, a schema name, a person id, a row value, a raw database error or a queue payload: the sanitizer keeps
| a field only when its name is on the allow-list AND its value is a finite number, a boolean, or a word of the closed vocabulary
| for that field. Anything else is dropped (and counted), never forwarded. Sinks (console, Sentry) receive the sanitized object only.
*/
export const SIGNAL_EVENTS = ["run_started", "run_finished", "run_skipped", "pressure_degraded"] as const;
export type SignalEvent = typeof SIGNAL_EVENTS[number];

export const SKIP_REASONS = ["disabled", "lease_held", "mixed_definition_versions"] as const;
export const STOP_REASONS = ["none", "deadline", "disabled", "pressure", "lease_lost", "population_unreadable", "internal_error"] as const;
export const RUN_OUTCOMES = ["complete", "partial", "aborted"] as const;
export const RUN_TRIGGERS = ["schedule", "operator"] as const;

const NUMBER_FIELDS = [
    "definitionVersion", "durationMs", "candidateSchools", "readSchools", "notProvisionedSchools", "unreadableSchools", "notAttemptedSchools",
    "unreadableTimeout", "unreadablePoolCapacity", "unreadableSchemaError", "unreadableConnection", "unreadableUnknown",
    "pressurePauses", "pressurePausedMs", "rowsRemovedForNonCandidates", "rowsRemovedSuperseded", "runsPurged", "expiredLeasesRecovered",
    "queueLagMs", "capacityWaiters", "connectionsWaiting",
] as const;
const BOOLEAN_FIELDS = ["degraded", "paused"] as const;
const WORD_FIELDS: Readonly<Record<string, readonly string[]>> = {
    trigger: RUN_TRIGGERS, outcome: RUN_OUTCOMES, stopReason: STOP_REASONS, reason: SKIP_REASONS,
    failureCode: STORED_FAILURE_REASONS,
};

export type SignalFields = Partial<Record<typeof NUMBER_FIELDS[number], number> & Record<typeof BOOLEAN_FIELDS[number], boolean> & {
    trigger: typeof RUN_TRIGGERS[number]; outcome: typeof RUN_OUTCOMES[number]; stopReason: typeof STOP_REASONS[number];
    reason: typeof SKIP_REASONS[number]; failureCode: typeof STORED_FAILURE_REASONS[number];
}>;
export interface Signal { event: SignalEvent; fields: Record<string, number | boolean | string>; dropped: number }

export function sanitizeSignal(event: SignalEvent, input: Record<string, unknown>): Signal {
    const fields: Record<string, number | boolean | string> = {};
    let dropped = 0;
    for (const [k, v] of Object.entries(input)) {
        if ((NUMBER_FIELDS as readonly string[]).includes(k) && typeof v === "number" && Number.isFinite(v)) fields[k] = v;
        else if ((BOOLEAN_FIELDS as readonly string[]).includes(k) && typeof v === "boolean") fields[k] = v;
        else if (k in WORD_FIELDS && typeof v === "string" && WORD_FIELDS[k].includes(v)) fields[k] = v;
        else dropped++;
    }
    return { event, fields, dropped };
}

export interface RefreshSignals { emit(event: SignalEvent, fields: SignalFields): void }

/** Local-dev / CI sink: one JSON line per event, sanitized. */
export function consoleRefreshSignals(write: (line: string) => void = (l) => console.info(l)): RefreshSignals {
    return { emit: (event, fields) => { const s = sanitizeSignal(event, fields); write(`[analytics-refresh] ${JSON.stringify({ event: s.event, ...s.fields, ...(s.dropped ? { droppedFields: s.dropped } : {}) })}`); } };
}
