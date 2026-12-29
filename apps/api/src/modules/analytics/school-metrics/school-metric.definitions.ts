/*
|--------------------------------------------------------------------------
| SCHOOL METRIC DEFINITIONS (R5.2 S6.2): T-1 to T-4, in code. Not a database registry.
|
| What this file is: the definitions of the four approved tenant-derived metrics (design sections 4.1 and 5, owner decision D-S6-04):
|   T-1 active students            T-2 active staff
|   T-3 active memberships by persona (memberships, not people)
|   T-4 hasData: a boolean plus the three counts it is derived from (no payment totals, no other finance figure)
| What it is not: a reader (school-metric.readers.ts), a writer, a scheduler or an API. T-5, T-6 and P-1..P-11 are out of scope.
|
| Versioning: every definition carries an explicit `version`. Changing a predicate or the meaning of a metric means bumping its
| version AND the pinned fingerprint in tests/analytics/school-metrics.unit.test.ts; that test fails if the descriptor changes
| while the version does not. Versions are never mixed: the read path serves one version per metric (design 6.4).
|
| Canonical predicates (S2 compatibility, see docs/audit/analytics-s6-2-metric-readers.md section 3):
|   T-1 uses ACTIVE_STUDENT_WHERE itself (the one rule for "does this student count", also used by the plan limit and dashboard).
|   T-2 uses the R5.1 analytics rule (isActive AND deletedAt IS NULL), NOT the plan-limit staff meter, which filters isActive only.
|   T-4 keeps the canonical SchoolTenantRepository.hasData semantics: TOTAL students, TOTAL staff, TOTAL payments (not "active").
|--------------------------------------------------------------------------
*/
import { ACTIVE_STUDENT_WHERE } from "../../students/domain/student-eligibility";

/** The fixed persona set (tenant `Persona` enum). A test pins it to the Prisma schemas. Order is the deterministic output order. */
export const PERSONAS = ["STAFF", "STUDENT", "GUARDIAN"] as const;
export type MetricPersona = typeof PERSONAS[number];
export const isMetricPersona = (v: unknown): v is MetricPersona => typeof v === "string" && (PERSONAS as readonly string[]).includes(v);

/** T-2: the R5.1 analytics staff rule. Kept here, as a constant, so the reader and the pinned descriptor cannot drift apart. */
export const ACTIVE_STAFF_WHERE = { isActive: true, deletedAt: null } as const;

/** T-3: which membership rows count. */
export const ACTIVE_MEMBERSHIP_WHERE = { status: "active" } as const;

/** T-4 thresholds, strict. Canonical: students > 0 OR staff > 1 OR payments > 0 (every school has a founding admin staff row). */
export const HAS_DATA_THRESHOLDS = Object.freeze({ studentsAbove: 0, staffAbove: 1, paymentsAbove: 0 });

export const deriveHasData = (students: number, staff: number, payments: number): boolean =>
    students > HAS_DATA_THRESHOLDS.studentsAbove || staff > HAS_DATA_THRESHOLDS.staffAbove || payments > HAS_DATA_THRESHOLDS.paymentsAbove;

/** Metric keys as stored by S6.1 (`AnalyticsSchoolMetric.metricKey`): registry identifiers, never tenant data. */
export const METRIC_KEYS = Object.freeze({
    activeStudents: "active_students",
    activeStaff: "active_staff",
    activeMemberships: "active_memberships",
    hasData: "has_data",
    hasDataStudents: "has_data_students",
    hasDataStaff: "has_data_staff",
    hasDataPayments: "has_data_payments",
} as const);
export type SchoolMetricKey = typeof METRIC_KEYS[keyof typeof METRIC_KEYS];

export type MetricUnit = "count" | "boolean";

export interface SchoolMetricDefinition {
    readonly id: "T-1" | "T-2" | "T-3" | "T-4";
    readonly key: SchoolMetricKey;
    /** Explicit definition version. Bump when `descriptor` changes. */
    readonly version: number;
    readonly unit: MetricUnit;
    /** The only dimension S6 allows (T-3). */
    readonly dimension: "persona" | null;
    /** Human-readable, canonical statement of what is counted. Pinned by a test; changing it requires a version bump. */
    readonly descriptor: string;
}

const where = (w: object) => JSON.stringify(w);

export const SCHOOL_METRIC_DEFINITIONS: readonly SchoolMetricDefinition[] = Object.freeze([
    { id: "T-1", key: METRIC_KEYS.activeStudents, version: 1, unit: "count", dimension: null, descriptor: `Student count where ${where(ACTIVE_STUDENT_WHERE)}` },
    { id: "T-2", key: METRIC_KEYS.activeStaff, version: 1, unit: "count", dimension: null, descriptor: `Staff count where ${where(ACTIVE_STAFF_WHERE)}` },
    { id: "T-3", key: METRIC_KEYS.activeMemberships, version: 1, unit: "count", dimension: "persona", descriptor: `Membership count where ${where(ACTIVE_MEMBERSHIP_WHERE)} grouped by persona in ${PERSONAS.join(",")}; memberships, not people` },
    { id: "T-4", key: METRIC_KEYS.hasData, version: 1, unit: "boolean", dimension: null, descriptor: `students>${HAS_DATA_THRESHOLDS.studentsAbove} OR staff>${HAS_DATA_THRESHOLDS.staffAbove} OR payments>${HAS_DATA_THRESHOLDS.paymentsAbove}` },
    { id: "T-4", key: METRIC_KEYS.hasDataStudents, version: 1, unit: "count", dimension: null, descriptor: "Student count, all rows (canonical hasData input)" },
    { id: "T-4", key: METRIC_KEYS.hasDataStaff, version: 1, unit: "count", dimension: null, descriptor: "Staff count, all rows (canonical hasData input)" },
    { id: "T-4", key: METRIC_KEYS.hasDataPayments, version: 1, unit: "count", dimension: null, descriptor: "Payment count, all rows (canonical hasData input)" },
] satisfies SchoolMetricDefinition[]);

export function definitionFor(key: SchoolMetricKey): SchoolMetricDefinition {
    const d = SCHOOL_METRIC_DEFINITIONS.find(x => x.key === key);
    if (!d) throw new Error("Unknown school metric key");
    return d;
}

/** The current version of one metric. Callers never choose a version; there is exactly one current version per key. */
export const currentVersionOf = (key: SchoolMetricKey): number => definitionFor(key).version;
