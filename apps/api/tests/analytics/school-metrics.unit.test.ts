// R5.2 S6.2: definitions, versioning, predicates, T-3 completeness, T-4 truth table, no inferred zeros, numbers-only output.
// No database: the reader runs against an in-memory tenant. The PostgreSQL reconciliation is in school-metrics.db.test.ts.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import {
    ACTIVE_MEMBERSHIP_WHERE, ACTIVE_STAFF_WHERE, HAS_DATA_THRESHOLDS, METRIC_KEYS, PERSONAS, SCHOOL_METRIC_DEFINITIONS, currentVersionOf, deriveHasData, isMetricPersona,
} from "../../src/modules/analytics/school-metrics/school-metric.definitions";
import { READ_ERROR_CODES, SchoolMetricReadError, toMetricValues, validateReadings, type SchoolMetricReadings } from "../../src/modules/analytics/school-metrics/school-metric.readings";
import { readSchoolMetrics } from "../../src/modules/analytics/school-metrics/school-metric.readers";
import { ACTIVE_STUDENT_WHERE } from "../../src/modules/students/domain/student-eligibility";
import { isValidMetricKey, METRIC_KEY_PATTERN } from "../../src/modules/analytics/read-model/read-model.constants";
import { emptyTenant, fakeSession, type Call, type FakeTenant } from "./school-metrics.helpers";
import { TenantReadFailure } from "../../src/modules/analytics/tenant-aggregation/tenant-aggregation.errors";

const API = join(__dirname, "../..");
const DIR = join(API, "src/modules/analytics/school-metrics");
const read = (p: string) => readFileSync(join(API, p), "utf8");
const D = new Date("2026-01-01T00:00:00Z");

const student = (isActive: boolean, graduatedAt: Date | null = null, extra: Record<string, unknown> = {}) => ({ isActive, graduatedAt, ...extra });
const staffRow = (isActive: boolean, deletedAt: Date | null = null) => ({ isActive, deletedAt });
const member = (persona: string, status: string, userId = `u-${Math.random()}`) => ({ persona, status, userId });
const readOf = (t: FakeTenant) => readSchoolMetrics(fakeSession(t));

describe("S6.2 definitions and versioning", () => {
    it("defines exactly T-1..T-4 as seven stored keys, no T-5, T-6 or platform metric", () => {
        assert.deepEqual(SCHOOL_METRIC_DEFINITIONS.map(d => d.key), ["active_students", "active_staff", "active_memberships", "has_data", "has_data_students", "has_data_staff", "has_data_payments"]);
        assert.deepEqual([...new Set(SCHOOL_METRIC_DEFINITIONS.map(d => d.id))], ["T-1", "T-2", "T-3", "T-4"]);
        assert.equal(new Set(SCHOOL_METRIC_DEFINITIONS.map(d => d.key)).size, SCHOOL_METRIC_DEFINITIONS.length);
        for (const d of SCHOOL_METRIC_DEFINITIONS) assert.doesNotMatch(d.key, /engagement|distinct|people|revenue|subscription|amount|total_paid/);
    });
    it("every key satisfies the S6.1 key rule (the database CHECK) and only T-3 has a dimension, which is persona", () => {
        for (const d of SCHOOL_METRIC_DEFINITIONS) assert.ok(isValidMetricKey(d.key) && METRIC_KEY_PATTERN.test(d.key), d.key);
        assert.deepEqual(SCHOOL_METRIC_DEFINITIONS.filter(d => d.dimension).map(d => [d.id, d.dimension]), [["T-3", "persona"]]);
    });
    it("every definition has an explicit whole-number current version of at least 1 (S6.1 CHECK), currently all 1", () => {
        for (const d of SCHOOL_METRIC_DEFINITIONS) { assert.ok(Number.isInteger(d.version) && d.version >= 1); assert.equal(currentVersionOf(d.key), d.version); }
        assert.deepEqual(SCHOOL_METRIC_DEFINITIONS.map(d => d.version), [1, 1, 1, 1, 1, 1, 1]);
    });
    it("VERSION PIN: the descriptor of each metric is pinned with its version; changing a predicate without bumping the version fails here", () => {
        const fingerprint = (d: { key: string; version: number; descriptor: string }) => createHash("sha256").update(`${d.key}|${d.version}|${d.descriptor}`).digest("hex").slice(0, 16);
        const pinned = Object.fromEntries(SCHOOL_METRIC_DEFINITIONS.map(d => [d.key, fingerprint(d)]));
        // To change a definition: bump `version` in the registry, then update the matching fingerprint below in the same commit.
        assert.deepEqual(pinned, PINNED_FINGERPRINTS);
    });
    it("T-1 is the canonical ACTIVE_STUDENT_WHERE itself, not a copy; T-2 is the R5.1 analytics rule; T-3 counts status active only", () => {
        assert.deepEqual(ACTIVE_STUDENT_WHERE, { isActive: true, graduatedAt: null });
        assert.deepEqual(ACTIVE_STAFF_WHERE, { isActive: true, deletedAt: null });
        assert.deepEqual(ACTIVE_MEMBERSHIP_WHERE, { status: "active" });
        assert.ok(SCHOOL_METRIC_DEFINITIONS[0].descriptor.includes(JSON.stringify(ACTIVE_STUDENT_WHERE)));
        assert.match(read("src/modules/analytics/school-metrics/school-metric.readers.ts"), /student\.count\(\{ where: ACTIVE_STUDENT_WHERE \}\)/);
        assert.match(read("src/modules/students/domain/student-eligibility.ts"), /export const ACTIVE_STUDENT_WHERE = \{ isActive: true, graduatedAt: null \} as const/);
    });
    it("T-2 matches the R5.1 reader's rule in analytics-read.repository.impl.ts, and T-4 matches SchoolTenantRepository.hasData (compatibility pins)", () => {
        assert.match(read("src/modules/analytics/repositories/analytics-read.repository.impl.ts"), /activeStaffCount[\s\S]{0,200}isActive: true, deletedAt: null/);
        const repo = read("src/modules/school/repositories/school-tenant.repository.ts");
        assert.match(repo, /this\.db\.student\.count\(\), this\.db\.staff\.count\(\), this\.db\.payment\.count\(\)/);
        assert.match(repo, /students > 0 \|\| staff > 1 \|\| payments > 0/);
        assert.deepEqual({ ...HAS_DATA_THRESHOLDS }, { studentsAbove: 0, staffAbove: 1, paymentsAbove: 0 });
    });
    it("the fixed persona set equals the Persona enum in both Prisma schemas, in order", () => {
        const en = (f: string) => [...(read(f).match(/enum Persona \{([^}]*)\}/)![1]).matchAll(/^\s*(\w+)\s*$/gm)].map(m => m[1]);
        assert.deepEqual([...PERSONAS], en("prisma/tenant.prisma"));
        assert.deepEqual([...PERSONAS], en("prisma/public.prisma"));
        assert.ok(isMetricPersona("STAFF") && !isMetricPersona("ADMIN") && !isMetricPersona(undefined) && !isMetricPersona(null) && !isMetricPersona(1));
    });
});

const PINNED_FINGERPRINTS: Record<string, string> = JSON.parse(`{
  "active_students": "cd86a92829ea88bd", "active_staff": "fd1a29cc98859f7d", "active_memberships": "11a42c816ccda18c", "has_data": "041a40e736a90a04", "has_data_students": "6145d598fa1cb8a5", "has_data_staff": "d5c1032d57e8853b", "has_data_payments": "85b57f964c963216" }`);

describe("S6.2 T-1 active students", () => {
    const n = async (rows: Array<Record<string, unknown>>) => (await readOf({ ...emptyTenant(), students: rows })).activeStudents;
    it("counts isActive and not graduated only", async () => {
        assert.equal(await n([student(true), student(true), student(false), student(true, D), student(false, D)]), 2);
    });
    it("a graduate stays on the books but is not counted; an inactive non-graduate is not counted; inactive graduates are not counted", async () => {
        assert.equal(await n([student(true, D)]), 0); assert.equal(await n([student(false)]), 0); assert.equal(await n([student(false, D)]), 0);
    });
    it("zero students gives 0, never null or an error", async () => { assert.equal(await n([]), 0); });
});

describe("S6.2 T-2 active staff", () => {
    const n = async (rows: Array<Record<string, unknown>>) => (await readOf({ ...emptyTenant(), staff: rows })).activeStaff;
    it("counts isActive and not soft-deleted only", async () => {
        assert.equal(await n([staffRow(true), staffRow(true), staffRow(false), staffRow(true, D), staffRow(false, D)]), 2);
    });
    it("differs on purpose from the plan-limit meter (isActive only): an active, soft-deleted row is not counted", async () => {
        assert.equal(await n([staffRow(true, D)]), 0);
    });
    it("zero staff gives 0", async () => { assert.equal(await n([]), 0); });
});

describe("S6.2 T-3 active memberships by persona", () => {
    const m = async (rows: Array<Record<string, unknown>>) => (await readOf({ ...emptyTenant(), memberships: rows })).activeMemberships;
    it("returns EVERY approved persona, zeros included, in the fixed order, for an empty school", async () => {
        const r = await m([]);
        assert.deepEqual(r, { STAFF: 0, STUDENT: 0, GUARDIAN: 0 });
        assert.deepEqual(Object.keys(r), [...PERSONAS]);
    });
    it("counts per persona and only status active (suspended and removed are excluded)", async () => {
        const r = await m([member("STAFF", "active"), member("STAFF", "active"), member("STAFF", "suspended"), member("STUDENT", "active"), member("STUDENT", "removed"), member("GUARDIAN", "removed")]);
        assert.deepEqual(r, { STAFF: 2, STUDENT: 1, GUARDIAN: 0 });
        assert.deepEqual(Object.keys(r), [...PERSONAS]);
    });
    it("counts memberships, not people: one user holding two personas is counted once in each", async () => {
        const r = await m([member("STAFF", "active", "same-user"), member("GUARDIAN", "active", "same-user"), member("STAFF", "active", "other")]);
        assert.deepEqual(r, { STAFF: 2, STUDENT: 0, GUARDIAN: 1 });
        assert.equal(r.STAFF + r.STUDENT + r.GUARDIAN, 3);                         // 3 memberships, 2 people
    });
    it("an unknown persona rejects the read with a fixed-text error that does not contain the value", async () => {
        const secret = "SECRET_PERSONA_VALUE";
        await assert.rejects(m([member(secret, "active")]), (e: unknown) => {
            assert.ok(e instanceof SchoolMetricReadError); assert.equal(e.code, "unknown_persona");
            assert.ok(!String(e.message).includes(secret) && !JSON.stringify(e).includes(secret) && !String(e.stack).includes(secret));
            return true;
        });
    });
    it("an unknown persona is never counted into a known one or dropped silently, even next to valid rows", async () => {
        await assert.rejects(m([member("STAFF", "active"), member("ADMIN", "active")]), SchoolMetricReadError);
    });
});

describe("S6.2 T-4 hasData", () => {
    const seed = (s: number, st: number, p: number): FakeTenant => ({ ...emptyTenant(), students: Array.from({ length: s }, () => student(true)), staff: Array.from({ length: st }, () => staffRow(true)), payments: Array.from({ length: p }, () => ({})) });
    it("truth table over students {0,1,5} x staff {0,1,2,3} x payments {0,1,7}: expected value comes from the stated rule, written independently", async () => {
        for (const s of [0, 1, 5]) for (const st of [0, 1, 2, 3]) for (const p of [0, 1, 7]) {
            const r = (await readOf(seed(s, st, p))).hasData;
            const expected = s > 0 || st > 1 || p > 0;
            assert.deepEqual(r, { value: expected, students: s, staff: st, payments: p }, `s=${s} st=${st} p=${p}`);
        }
    });
    it("strict thresholds: staff exactly 1 (the founding admin) is false, staff exactly 2 is true", async () => {
        assert.equal((await readOf(seed(0, 1, 0))).hasData.value, false);
        assert.equal((await readOf(seed(0, 2, 0))).hasData.value, true);
        assert.equal(deriveHasData(0, 1, 0), false); assert.equal(deriveHasData(0, 2, 0), true);
    });
    it("each input alone is enough: one student, or one payment, or two staff", async () => {
        assert.equal((await readOf(seed(1, 0, 0))).hasData.value, true);
        assert.equal((await readOf(seed(0, 0, 1))).hasData.value, true);
        assert.equal((await readOf(seed(0, 2, 0))).hasData.value, true);
        assert.equal((await readOf(seed(0, 0, 0))).hasData.value, false);
    });
    it("T-4 inputs are TOTALS (canonical): an inactive or graduated student and a soft-deleted staff row still count toward hasData, unlike T-1 and T-2", async () => {
        const t = { ...emptyTenant(), students: [student(false, D)], staff: [staffRow(false, D), staffRow(false, D)] };
        const r = await readOf(t);
        assert.deepEqual([r.activeStudents, r.activeStaff], [0, 0]);
        assert.deepEqual(r.hasData, { value: true, students: 1, staff: 2, payments: 0 });
    });
    it("returns the boolean and the three counts only: no payment amount, status, date or id", async () => {
        const r = await readOf({ ...emptyTenant(), payments: [{ amountKobo: 5000n, reference: "REF-SECRET", status: "CONFIRMED" }] });
        assert.deepEqual(Object.keys(r.hasData), ["value", "students", "staff", "payments"]);
        assert.ok(!JSON.stringify(r, (_k, v) => typeof v === "bigint" ? v.toString() : v).includes("REF-SECRET"));
    });
});

describe("S6.2 no inferred zeros: failures stay failures", () => {
    const t = { ...emptyTenant(), students: [student(true)] };
    const failing = (model: string, err: Error) => readSchoolMetrics(fakeSession(t, { fail: c => c.model === model ? err : undefined }));
    for (const model of ["student", "staff", "membership", "payment"]) {
        it(`a failing ${model} statement rejects the whole read with the original error (no partial result, no zero)`, async () => {
            const err = new Error(`relation "tenant_x.${model}" does not exist`);
            await assert.rejects(failing(model, err), (e: unknown) => e === err);
        });
    }
    it("a timeout from the session (TenantReadFailure) propagates unchanged for the caller to classify", async () => {
        const f = new TenantReadFailure("timeout");
        await assert.rejects(failing("payment", f), (e: unknown) => e === f);
    });
    it("a missing table or migration mismatch is an error, not zero", async () => {
        await assert.rejects(failing("membership", Object.assign(new Error("column does not exist"), { code: "42703" })), /column does not exist/);
    });
    it("counts that are not non-negative safe integers are errors (invalid_count), whatever the statement", async () => {
        for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "7", null, 10n, 2 ** 60]) {
            await assert.rejects(readSchoolMetrics(fakeSession(t, { override: c => (c.model === "staff" && c.method === "count" ? bad : undefined) })), (e: unknown) => e instanceof SchoolMetricReadError && e.code === "invalid_count", String(bad));
        }
        await assert.rejects(readSchoolMetrics(fakeSession(t, { override: c => (c.method === "groupBy" ? [{ persona: "STAFF", _count: { _all: -3 } }] : undefined) })), SchoolMetricReadError);
        await assert.rejects(readSchoolMetrics(fakeSession(t, { override: c => (c.method === "groupBy" ? [{ persona: "STAFF", _count: { _all: 1 } }, { persona: "STAFF", _count: { _all: 1 } }] : undefined) })), SchoolMetricReadError);
    });
    it("the reader's own error codes are a closed set and its messages are fixed text", () => {
        assert.deepEqual([...READ_ERROR_CODES], ["unknown_persona", "invalid_count", "invalid_output"]);
        for (const c of READ_ERROR_CODES) assert.equal(new SchoolMetricReadError(c).message, `School metric read failed: ${c}`);
    });
});

describe("S6.2 numbers-only output boundary", () => {
    const good = (): SchoolMetricReadings => ({ activeStudents: 3, activeStaff: 2, activeMemberships: { STAFF: 2, STUDENT: 3, GUARDIAN: 0 }, hasData: { value: true, students: 5, staff: 2, payments: 0 } });
    const walk = (v: unknown, path = "", out: Array<[string, unknown]> = []) => { if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, `${path}.${k}`, out); else out.push([path, v]); return out; };

    it("a real reader result contains only finite whole numbers and booleans at the leaves, and only the approved keys", async () => {
        const rows = { ...emptyTenant(), students: [student(true, null, { firstName: "SENTINEL_NAME", id: "SENTINEL_ID", dateOfBirth: new Date("2010-02-03") })], staff: [staffRow(true), { isActive: true, deletedAt: null, email: "sentinel@example.test" }], memberships: [member("STAFF", "active", "SENTINEL_USER")], payments: [{ payerName: "SENTINEL_PAYER", reference: "SENTINEL_REF" }] };
        const r = await readOf(rows);
        for (const [p, v] of walk(r)) assert.ok(typeof v === "boolean" || (typeof v === "number" && Number.isSafeInteger(v) && v >= 0), `${p}`);
        assert.deepEqual(walk(r).map(([p]) => p), [".activeStudents", ".activeStaff", ".activeMemberships.STAFF", ".activeMemberships.STUDENT", ".activeMemberships.GUARDIAN", ".hasData.value", ".hasData.students", ".hasData.staff", ".hasData.payments"]);
        assert.ok(!/SENTINEL|sentinel/.test(JSON.stringify(r)));
        assert.ok(Object.isFrozen(r) && Object.isFrozen(r.hasData) && Object.isFrozen(r.activeMemberships));
    });
    it("the guard accepts a valid shape and returns a copy", () => { const g = good(); const v = validateReadings(g); assert.deepEqual(v, g); assert.notEqual(v, g); });
    it("NEGATIVE: the guard rejects identifiers, names, row objects, dates, raw error text and any string", () => {
        const cases: Array<[string, (g: any) => void]> = [
            ["school id", g => { g.schoolId = "sch-1"; }],
            ["schema name", g => { g.schemaName = "school_abc"; }],
            ["row object in a count", g => { g.activeStudents = { id: "s1", firstName: "Ada" }; }],
            ["array of rows", g => { g.activeStaff = [{ id: "x" }]; }],
            ["name string", g => { g.activeStudents = "Ada Obi"; }],
            ["date of birth", g => { g.dateOfBirth = new Date(); }],
            ["raw error text", g => { g.error = 'relation "tenant_x.Student" does not exist'; }],
            ["error text in hasData", g => { g.hasData.reason = "boom"; }],
            ["extra persona key", g => { g.activeMemberships.ADMIN = 1; }],
            ["raw persona key instead of a fixed one", g => { delete g.activeMemberships.STAFF; g.activeMemberships["u-123"] = 2; }],
            ["missing persona", g => { delete g.activeMemberships.GUARDIAN; }],
            ["NaN", g => { g.activeStudents = NaN; }], ["Infinity", g => { g.activeStaff = Infinity; }], ["negative", g => { g.activeStudents = -1; }], ["fraction", g => { g.activeStaff = 1.5; }],
            ["bigint", g => { g.hasData.payments = 4n; }], ["boolean as count", g => { g.activeStudents = true; }], ["number as boolean", g => { g.hasData.value = 1; }],
            ["hasData inconsistent with its inputs", g => { g.hasData.value = false; }],
            ["null", g => { g.activeStudents = null; }],
        ];
        for (const [label, mutate] of cases) { const g = good(); mutate(g); assert.throws(() => validateReadings(g), (e: unknown) => e instanceof SchoolMetricReadError && e.code === "invalid_output", label); }
        for (const x of [null, undefined, "s", 3, [], () => 1]) assert.throws(() => validateReadings(x), SchoolMetricReadError);
    });
    it("toMetricValues maps readings to closed keys, fixed personas, current versions and whole numbers (booleans 0/1)", () => {
        const rows = toMetricValues(good());
        assert.deepEqual(rows.map(r => [r.metricKey, r.persona, r.value]), [
            ["active_students", null, 3], ["active_staff", null, 2], ["active_memberships", "STAFF", 2], ["active_memberships", "STUDENT", 3], ["active_memberships", "GUARDIAN", 0],
            ["has_data", null, 1], ["has_data_students", null, 5], ["has_data_staff", null, 2], ["has_data_payments", null, 0]]);
        for (const r of rows) { assert.ok(isValidMetricKey(r.metricKey)); assert.equal(r.definitionVersion, currentVersionOf(r.metricKey)); assert.deepEqual(Object.keys(r), ["metricKey", "persona", "definitionVersion", "value"]); }
        assert.deepEqual(toMetricValues({ ...good(), hasData: { value: false, students: 0, staff: 1, payments: 0 } }).find(r => r.metricKey === "has_data")!.value, 0);
        assert.deepEqual(new Set(rows.map(r => r.metricKey)), new Set(SCHOOL_METRIC_DEFINITIONS.map(d => d.key)));
        assert.throws(() => toMetricValues({ ...good(), activeStudents: -1 } as never), SchoolMetricReadError);
    });
});

describe("S6.2 readers are read-only, tenant-session-only and do not touch the read model", () => {
    it("the reader issues only count and groupBy on student, staff, membership and payment, each through session.run", async () => {
        const calls: Call[] = [];
        await readSchoolMetrics(fakeSession(emptyTenant(), { calls }));
        assert.deepEqual(calls.map(c => `${c.model}.${c.method}`), ["student.count", "staff.count", "membership.groupBy", "student.count", "staff.count", "payment.count"]);
    });
    it("a fake that rejects every other statement proves no write or other read is attempted (create/update/delete/upsert/raw would reject)", async () => {
        await readSchoolMetrics(fakeSession(emptyTenant()));
    });
    it("source: no write calls, no raw SQL, no schema/pool/client/context imports, no read-model layer, no public tables, in any school-metrics file", () => {
        for (const f of readdirSync(DIR)) {
            const src = readFileSync(join(DIR, f), "utf8");
            const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
            assert.doesNotMatch(code, /\.(create|createMany|update|updateMany|upsert|delete|deleteMany)\s*\(/, f);
            assert.doesNotMatch(code, /\$(executeRaw|queryRaw|executeRawUnsafe|queryRawUnsafe|transaction)|\bINSERT\b|\bUPDATE\b|\bDELETE\b|\bALTER\b|\bDROP\b|\bCREATE\b/, f);
            assert.doesNotMatch(code, /Analytics(SchoolMetric|RefreshRun)|analytics(SchoolMetric|RefreshRun)|readModelStore|read-model/, f);
            for (const m of code.matchAll(/(?:from|require\()\s*["']([^"']+)["']/g)) assert.doesNotMatch(m[1], /generated|prisma\.client|tenant\.context|tenant-pool|\/pool\/|read-model|school\/|public/i, `${f} imports ${m[1]}`);
            assert.doesNotMatch(code, /schemaName|tenantSchema|search_path|TenantContext|getTenantClient|withTenantTransaction|setTimeout|Promise\.all|for await|retry|queue|bullmq/i, f);
        }
    });
    it("the reader takes exactly one argument, the session: no schema name, school id or client can be passed in", () => {
        assert.equal(readSchoolMetrics.length, 1);
        assert.match(read("src/modules/analytics/school-metrics/school-metric.readers.ts"), /export async function readSchoolMetrics\(session: TenantReadSession\)/);
    });
    it("the metrics modules are imported ONLY by the S6.3 refresh and S6.4 platform-read modules (no route, controller, container registration or export wiring)", () => {
        const walk = (d: string, acc: string[] = []): string[] => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); e.isDirectory() ? walk(p, acc) : p.endsWith(".ts") && acc.push(p); } return acc; };
        for (const f of walk(join(API, "src"))) {
            if (f.startsWith(DIR) || f.includes("/generated/") || f.includes("/modules/analytics/refresh/") || f.includes("/modules/analytics/platform-read/")) continue;
            assert.doesNotMatch(readFileSync(f, "utf8"), /school-metrics\/school-metric/, f);
        }
    });
});
