/*
|--------------------------------------------------------------------------
| SCHOOL METRIC READINGS (R5.2 S6.2): the ONLY shape a per-school reader may return, plus the run-time guard that enforces it.
|
| Numbers-only boundary: finite non-negative whole numbers, booleans, and the fixed persona keys. No row, id, name, schema name, date,
| free text or raw database error can be represented by this type, and `validateReadings` re-checks every value at run time
| (a reader that returned anything else would be a failed read, never a leak). A compile-time guard mirrors the one in the
| S2 aggregator types.
|--------------------------------------------------------------------------
*/
import { METRIC_KEYS, PERSONAS, SCHOOL_METRIC_DEFINITIONS, currentVersionOf, deriveHasData, type MetricPersona, type SchoolMetricKey } from "./school-metric.definitions";

export interface HasDataReading {
    readonly value: boolean;
    /** The three canonical inputs (totals, not "active"). Nothing else: no payment amounts. */
    readonly students: number;
    readonly staff: number;
    readonly payments: number;
}

export interface SchoolMetricReadings {
    /** T-1 */ readonly activeStudents: number;
    /** T-2 */ readonly activeStaff: number;
    /** T-3: EVERY approved persona is present, zero included. Memberships, not people. */
    readonly activeMemberships: Readonly<Record<MetricPersona, number>>;
    /** T-4 */ readonly hasData: HasDataReading;
}

/** Closed failure vocabulary of the reader itself. Messages are fixed text: they never carry a value from the tenant. */
export const READ_ERROR_CODES = ["unknown_persona", "invalid_count", "invalid_output"] as const;
export type SchoolMetricReadErrorCode = typeof READ_ERROR_CODES[number];

export class SchoolMetricReadError extends Error {
    constructor(public readonly code: SchoolMetricReadErrorCode) {
        super(`School metric read failed: ${code}`);
        this.name = "SchoolMetricReadError";
    }
}

const isCount = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

/** A database count must be a non-negative safe integer; anything else is an error, never coerced (and never printed). */
export function asCount(n: unknown): number {
    if (!isCount(n)) throw new SchoolMetricReadError("invalid_count");
    return n;
}

const exactKeys = (o: object, keys: readonly string[]) => {
    const present = Object.keys(o);
    return present.length === keys.length && keys.every(k => Object.prototype.hasOwnProperty.call(o, k));
};

/** Returns a fresh, frozen copy built field by field (so no extra property can ride along), or throws `invalid_output`. */
export function validateReadings(value: unknown): SchoolMetricReadings {
    const bad = (): never => { throw new SchoolMetricReadError("invalid_output"); };
    if (!value || typeof value !== "object" || Array.isArray(value)) return bad();
    const v = value as Record<string, unknown>;
    if (!exactKeys(v, ["activeStudents", "activeStaff", "activeMemberships", "hasData"])) return bad();
    if (!isCount(v.activeStudents) || !isCount(v.activeStaff)) return bad();

    const m = v.activeMemberships as Record<string, unknown> | null;
    if (!m || typeof m !== "object" || Array.isArray(m) || !exactKeys(m, PERSONAS)) return bad();
    const memberships = {} as Record<MetricPersona, number>;
    for (const p of PERSONAS) { const n = m[p]; if (!isCount(n)) return bad(); memberships[p] = n; }

    const h = v.hasData as Record<string, unknown> | null;
    if (!h || typeof h !== "object" || Array.isArray(h) || !exactKeys(h, ["value", "students", "staff", "payments"])) return bad();
    if (typeof h.value !== "boolean" || !isCount(h.students) || !isCount(h.staff) || !isCount(h.payments)) return bad();
    if (h.value !== deriveHasData(h.students, h.staff, h.payments)) return bad();      // the boolean must be the one its inputs give

    return Object.freeze({
        activeStudents: v.activeStudents,
        activeStaff: v.activeStaff,
        activeMemberships: Object.freeze(memberships),
        hasData: Object.freeze({ value: h.value, students: h.students, staff: h.staff, payments: h.payments }),
    });
}

/*
| Compile-time guard (checked by `npm run typecheck`): every leaf of the readings type is a number or a boolean.
| A string-valued field (an id, a name, a schema, an error message) added to SchoolMetricReadings fails the build.
*/
type Leaves<T> = T extends object ? { [P in keyof T]: Leaves<T[P]> }[keyof T] : T;
type NonNumericLeaf = Exclude<Leaves<SchoolMetricReadings>, number | boolean>;
export const READINGS_HOLD_ONLY_NUMBERS_AND_BOOLEANS: [NonNumericLeaf] extends [never] ? true : never = true;

/** One value in the shape S6.1 stores (key format and vocabularies are checked against the S6.1 constants in tests; this layer must not import the read-model directory, owner decision A2): closed key, optional persona from the fixed set, the metric's current version, a whole number (booleans are 0/1). */
export interface SchoolMetricValue {
    readonly metricKey: SchoolMetricKey;
    readonly persona: MetricPersona | null;
    readonly definitionVersion: number;
    readonly value: number;
}

/** Pure mapping of validated readings to storable values (no I/O). 4 plain values + 3 personas + 3 T-4 inputs, in a fixed order. */
export function toMetricValues(readings: SchoolMetricReadings): SchoolMetricValue[] {
    const r = validateReadings(readings);
    const row = (metricKey: SchoolMetricKey, value: number, persona: MetricPersona | null = null): SchoolMetricValue => {
        return { metricKey, persona, definitionVersion: currentVersionOf(metricKey), value };
    };
    return [
        row(METRIC_KEYS.activeStudents, r.activeStudents),
        row(METRIC_KEYS.activeStaff, r.activeStaff),
        ...PERSONAS.map(p => row(METRIC_KEYS.activeMemberships, r.activeMemberships[p], p)),
        row(METRIC_KEYS.hasData, r.hasData.value ? 1 : 0),
        row(METRIC_KEYS.hasDataStudents, r.hasData.students),
        row(METRIC_KEYS.hasDataStaff, r.hasData.staff),
        row(METRIC_KEYS.hasDataPayments, r.hasData.payments),
    ];
}

/** Every definition appears exactly once in the mapping's key set. */
export const METRIC_VALUE_KEYS: readonly SchoolMetricKey[] = SCHOOL_METRIC_DEFINITIONS.map(d => d.key);
