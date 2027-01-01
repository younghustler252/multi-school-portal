/*
|--------------------------------------------------------------------------
| SCHOOL METRIC READERS (R5.2 S6.2): one function, one school, read-only, numbers only.
|
| `readSchoolMetrics(session)` computes T-1..T-4 for the ONE school whose transaction `session` belongs to.
|  - Tenant access is only through the existing `TenantReadSession` (the S2 reader abstraction: one read-only transaction,
|    database-side statement timeout, schema chosen by the platform from a School record). This file accepts no schema name,
|    no school id, no client and no connection, and imports no tenant context, pool, Prisma client or the read-model layer.
|  - Statements are sequential (one transaction = one connection). Only `count` and `groupBy` are issued: no write of any kind.
|  - No inferred zeros: a failing statement rejects the whole read with the ORIGINAL error (the caller, S6.3, classifies it into the
|    closed vocabulary). A partially computed result is never returned. Values that are not non-negative safe integers, and persona
|    values outside the fixed set, reject with a SchoolMetricReadError whose message holds no tenant value.
|  - Not here: fan-out, scheduling, retries, persistence, platform API (S6.3 and later).
|--------------------------------------------------------------------------
*/
import { ACTIVE_STUDENT_WHERE } from "../../students/domain/student-eligibility";
import type { TenantReadSession } from "../tenant-aggregation/tenant-aggregation.types";
import { ACTIVE_MEMBERSHIP_WHERE, ACTIVE_STAFF_WHERE, PERSONAS, deriveHasData, isMetricPersona, type MetricPersona } from "./school-metric.definitions";
import { SchoolMetricReadError, asCount, validateReadings, type SchoolMetricReadings } from "./school-metric.readings";

export async function readSchoolMetrics(session: TenantReadSession): Promise<SchoolMetricReadings> {
    // T-1: the canonical student rule, unchanged.
    const activeStudents = asCount(await session.run(db => db.student.count({ where: ACTIVE_STUDENT_WHERE })));
    // T-2: the R5.1 analytics staff rule.
    const activeStaff = asCount(await session.run(db => db.staff.count({ where: ACTIVE_STAFF_WHERE })));

    // T-3: active membership ROWS per persona. A person holding two personas is counted once in each; one person is never de-duplicated.
    const groups = await session.run(db => db.membership.groupBy({ by: ["persona"], where: ACTIVE_MEMBERSHIP_WHERE, _count: { _all: true } }));
    const memberships: Record<MetricPersona, number> = { STAFF: 0, STUDENT: 0, GUARDIAN: 0 };
    const seen = new Set<string>();
    for (const g of groups as unknown as ReadonlyArray<{ persona: unknown; _count: { _all: unknown } }>) {
        if (!isMetricPersona(g.persona)) throw new SchoolMetricReadError("unknown_persona");      // never echo the value
        if (seen.has(g.persona)) throw new SchoolMetricReadError("invalid_output");
        seen.add(g.persona);
        memberships[g.persona] = asCount(g._count?._all);
    }

    // T-4: canonical hasData inputs are TOTALS (SchoolTenantRepository.hasData counts every row), not the active figures above.
    const students = asCount(await session.run(db => db.student.count()));
    const staff = asCount(await session.run(db => db.staff.count()));
    const payments = asCount(await session.run(db => db.payment.count()));

    return validateReadings({
        activeStudents,
        activeStaff,
        activeMemberships: Object.fromEntries(PERSONAS.map(p => [p, memberships[p]])),
        hasData: { value: deriveHasData(students, staff, payments), students, staff, payments },
    });
}
