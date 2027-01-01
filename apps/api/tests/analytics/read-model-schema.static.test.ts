// R5.2 S6.1: static checks that the Prisma schema, the migration SQL, the rollback SQL and the TypeScript vocabularies agree, and that the
// slice touches the PUBLIC schema only. No database needed; the DB-backed counterpart is read-model-persistence.db.test.ts.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { API_ROOT } from "./read-model-boundary";
import { METRIC_ROW_STATUSES, STORED_FAILURE_REASONS, REFRESH_TRIGGERS, REFRESH_OUTCOMES, METRIC_KEY_PATTERN, isValidMetricKey } from "../../src/modules/analytics/read-model/read-model.constants";

const MIGRATION = "20261229120000_analytics_read_model_persistence";
const read = (p: string) => readFileSync(join(API_ROOT, p), "utf8");
const publicSchema = read("prisma/public.prisma");
const up = read(`prisma/migrations/${MIGRATION}/migration.sql`);
const down = read(`prisma/rollbacks/${MIGRATION}.down.sql`);
const code = (sql: string) => sql.replace(/--.*$/gm, "");

const prismaEnum = (name: string) => [...(publicSchema.match(new RegExp(`enum ${name} \\{([^}]*)\\}`))?.[1] ?? "").matchAll(/^\s*(\w+)\s*$/gm)].map(m => m[1]);
const sqlEnum = (name: string) => [...(code(up).match(new RegExp(`CREATE TYPE "${name}" AS ENUM \\(([^)]*)\\)`))?.[1] ?? "").matchAll(/'([^']+)'/g)].map(m => m[1]);

describe("S6.1 vocabularies agree across Prisma, migration SQL and TypeScript", () => {
    const pairs: Array<[string, readonly string[]]> = [
        ["AnalyticsMetricRowStatus", METRIC_ROW_STATUSES], ["AnalyticsFailureReason", STORED_FAILURE_REASONS],
        ["AnalyticsRunTrigger", REFRESH_TRIGGERS], ["AnalyticsRunOutcome", REFRESH_OUTCOMES],
    ];
    for (const [name, ts] of pairs) {
        it(name, () => {
            assert.deepEqual(prismaEnum(name), [...ts]);
            assert.deepEqual(sqlEnum(name), [...ts]);
        });
    }
    it("the stored failure vocabulary is the approved closed set (no request-time state, no free text)", () => {
        assert.deepEqual([...STORED_FAILURE_REASONS], ["timeout", "pool_capacity", "schema_error", "connection_error", "unknown"]);
    });
    it("the metric-key pattern in TypeScript is the one in the CHECK constraint", () => {
        assert.ok(code(up).includes(`'${METRIC_KEY_PATTERN.source}'`));
        assert.ok(isValidMetricKey("active_students") && isValidMetricKey("t3_members_by_persona"));
        for (const bad of ["", "Active", "1abc", "a-b", "a b", "x".repeat(65), "school.id", "a;drop"]) assert.ok(!isValidMetricKey(bad), bad);
    });
});

describe("S6.1 stores only approved aggregate fields", () => {
    const model = (name: string) => publicSchema.match(new RegExp(`model ${name} \\{([\\s\\S]*?)\\n\\}`))![1];
    const fields = (name: string) => [...model(name).matchAll(/^\s{2}(\w+)\s+\S+/gm)].map(m => m[1]).filter(f => !["@@index"].includes(f));
    it("AnalyticsSchoolMetric has exactly the approved columns (no schema name, no row-level data, no free-text error, no history)", () => {
        assert.deepEqual(fields("AnalyticsSchoolMetric").sort(), ["asOf", "createdAt", "definitionVersion", "id", "lastAttemptAt", "lastFailureReason", "metricKey", "persona", "refreshRun", "refreshRunId", "school", "schoolId", "status", "updatedAt", "value"].sort());
    });
    it("AnalyticsRefreshRun has counts and closed codes only: no school ids, schema names, per-school values or error text", () => {
        assert.deepEqual(fields("AnalyticsRefreshRun").sort(), ["candidateSchools", "createdAt", "definitionVersion", "finishedAt", "id", "metrics", "notProvisionedSchools", "outcome", "readSchools", "startedAt", "trigger", "unreadableConnection", "unreadablePoolCapacity", "unreadableSchemaError", "unreadableSchools", "unreadableTimeout", "unreadableUnknown"].sort());
        assert.doesNotMatch(model("AnalyticsRefreshRun"), /\b(Json|Bytes)\b|schemaName/i);
        assert.equal([...model("AnalyticsRefreshRun").matchAll(/\bString\b/g)].length, 1, "the only String column is the id");
    });
    it("no lease, scheduler or retry columns exist yet (S6.3) and no history table exists (A5)", () => {
        assert.doesNotMatch(model("AnalyticsRefreshRun") + model("AnalyticsSchoolMetric"), /lease|heartbeat|retry|attempts|checkpoint|history/i);
        assert.doesNotMatch(publicSchema, /model Analytics\w*History/);
    });
});

describe("S6.1 touches the public schema only", () => {
    const stmts = code(up).split(";").map(s => s.trim()).filter(Boolean);
    const OWN = /"Analytics(SchoolMetric|RefreshRun)"/;
    it("every statement creates or alters only the two new tables and their own enums, or adds a foreign key to School", () => {
        for (const s of stmts) {
            if (/^CREATE TYPE "Analytics\w+" AS ENUM/.test(s)) continue;
            if (/^CREATE TABLE "Analytics(SchoolMetric|RefreshRun)"/.test(s)) continue;
            if (/^CREATE (UNIQUE )?INDEX "Analytics\w+"\s+ON "Analytics(SchoolMetric|RefreshRun)"/.test(s)) continue;
            if (/^ALTER TABLE "Analytics(SchoolMetric|RefreshRun)"/.test(s)) continue;
            assert.fail(`unexpected statement: ${s.slice(0, 120)}`);
        }
        assert.ok(OWN.test(code(up)));
    });
    it("no statement creates a schema, sets search_path, drops anything, or names a tenant object", () => {
        assert.doesNotMatch(code(up), /CREATE SCHEMA|search_path|\bDROP\b|\bTRUNCATE\b|(?<!ON )\bDELETE\b|(?<!ON )\bUPDATE\b|\bINSERT\b|GRANT|REVOKE|CREATE ROLE|ALTER ROLE|tenant/i);
        assert.doesNotMatch(code(up), /ALTER TABLE "(?!Analytics)/, "only the new tables are altered");
    });
    it("the only foreign keys are to School and to the run table", () => {
        const refs = [...code(up).matchAll(/REFERENCES "(\w+)"/g)].map(m => m[1]).sort();
        assert.deepEqual(refs, ["AnalyticsRefreshRun", "School"]);
    });
    it("the tenant Prisma schema and tenant migrations do not mention the read model", () => {
        assert.doesNotMatch(read("prisma/tenant.prisma"), /Analytics(SchoolMetric|RefreshRun)/);
        const dir = join(API_ROOT, "prisma/tenant-migrations");
        if (existsSync(dir)) for (const f of readdirSync(dir, { recursive: true }) as string[]) if (f.endsWith(".sql")) assert.doesNotMatch(read(`prisma/tenant-migrations/${f}`), /Analytics(SchoolMetric|RefreshRun)/, f);
    });
    it("the migration is the newest in the folder and is not Prisma-mutated later (ordering)", () => {
        const names = readdirSync(join(API_ROOT, "prisma/migrations")).filter(n => /^\d{14}_/.test(n)).sort();
        assert.equal(names[names.length - 1], MIGRATION);
    });
});

describe("S6.1 run coverage invariants in the migration", () => {
    const sql = code(up);
    it("keeps the <= partition check and adds an equality check that applies to complete runs only", () => {
        assert.match(sql, /"AnalyticsRefreshRun_partition_chk" CHECK \(\s*"readSchools" \+ "unreadableSchools" \+ "notProvisionedSchools" <= "candidateSchools"\s*\)/);
        assert.match(sql, /"AnalyticsRefreshRun_complete_coverage_chk" CHECK \(\s*"outcome" IS DISTINCT FROM 'complete'\s*OR "readSchools" \+ "unreadableSchools" \+ "notProvisionedSchools" = "candidateSchools"\s*\)/);
    });
});

describe("S6.1 rollback SQL", () => {
    it("drops exactly what the migration creates, dependants first, and nothing else", () => {
        const stmts = code(down).split(";").map(s => s.trim()).filter(Boolean);
        assert.deepEqual(stmts, [
            'DROP TABLE "AnalyticsSchoolMetric"', 'DROP TABLE "AnalyticsRefreshRun"',
            'DROP TYPE "AnalyticsMetricRowStatus"', 'DROP TYPE "AnalyticsFailureReason"', 'DROP TYPE "AnalyticsRunTrigger"', 'DROP TYPE "AnalyticsRunOutcome"',
        ]);
        assert.doesNotMatch(code(down), /CASCADE|School"\s*;|Persona/);
    });
    it("is labelled as a disposable-database-only procedure, not a production runbook", () => {
        assert.match(down, /DISPOSABLE-DATABASE-ONLY/);
        assert.match(down, /NOT a production rollback runbook/);
    });
    it("is kept outside prisma/migrations so `migrate deploy` can never run it", () => {
        assert.ok(!existsSync(join(API_ROOT, "prisma/migrations", MIGRATION, "down.sql")));
        assert.ok(existsSync(join(API_ROOT, `prisma/rollbacks/${MIGRATION}.down.sql`)));
    });
});
