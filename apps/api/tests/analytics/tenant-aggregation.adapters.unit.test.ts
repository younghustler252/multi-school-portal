/* The adapters around the aggregator, with fakes (no database): error classification, the read runner's statements and budget,
   and the population query. The real transaction behaviour is proven against PostgreSQL in tenant-aggregation.db.test.ts.
   Run: tsx --import ./tests/setup/env.ts --test tests/analytics/tenant-aggregation.adapters.unit.test.ts */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { classifyTenantError } from "../../src/modules/analytics/tenant-aggregation/classify-tenant-error";
import { PrismaTenantReadRunner } from "../../src/modules/analytics/tenant-aggregation/prisma-tenant-read.runner";
import { PrismaTenantPopulationSource } from "../../src/modules/analytics/tenant-aggregation/prisma-tenant-population.source";
import type { PlatformTransactionRunner } from "../../src/modules/analytics/tenant-aggregation/platform-bounded-read";
import { TenantReadFailure } from "../../src/modules/analytics/tenant-aggregation/tenant-aggregation.errors";
import { TenantContext } from "../../src/infrastructure/database/prisma/tenant.context";
import type { TenantReadSpec } from "../../src/modules/analytics/tenant-aggregation/tenant-aggregation.types";
import { candidate, SPEC, schemaOf } from "./tenant-aggregation.helpers";

/** The shapes the Prisma 7 client engine + adapter-pg give us (and the pool manager's own error). */
const driverError = (code: string, kind = "postgres") => Object.assign(new Error("DriverAdapterError"), { name: "DriverAdapterError", cause: { kind, code, message: "x", severity: "ERROR" } });
const prismaWrapped = (prismaCode: string, driver: unknown, message = "m") => Object.assign(new Error(message), { code: prismaCode, meta: { driverAdapterError: driver } });

describe("classifyTenantError: one closed reason per failure", () => {
    const table: [string, unknown, string][] = [
        ["pool manager capacity error", Object.assign(new Error("All 10 tenant database pools are busy"), { code: "TENANT_POOL_CAPACITY" }), "pool_capacity"],
        ["Prisma could not start a transaction in time", Object.assign(new Error("Unable to start a transaction in the given time."), { code: "P2028" }), "pool_capacity"],
        ["statement_timeout (57014) as adapter cause", driverError("57014"), "timeout"],
        ["statement_timeout wrapped by Prisma meta", prismaWrapped("P2010", driverError("57014")), "timeout"],
        ["statement_timeout as a bare pg error", Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" }), "timeout"],
        ["statement_timeout seen only in the message", new Error("ERROR: canceling statement due to statement timeout"), "timeout"],
        ["Prisma expired transaction", Object.assign(new Error("Transaction API error: A query cannot be executed on an expired transaction. The timeout for this transaction was 3000 ms"), { code: "P2028" }), "timeout"],
        ["socket timeout", Object.assign(new Error("Operation has timed out"), { code: "P1008" }), "timeout"],
        ["missing table (P2021)", prismaWrapped("P2021", driverError("42P01", "TableDoesNotExist")), "schema_error"],
        ["missing column (P2022)", prismaWrapped("P2022", driverError("42703", "ColumnNotFound")), "schema_error"],
        ["missing relation SQLSTATE only", driverError("42P01"), "schema_error"],
        ["missing column SQLSTATE only", driverError("42703"), "schema_error"],
        ["cannot reach database", Object.assign(new Error("Can't reach database server"), { code: "P1001" }), "connection_error"],
        ["connection closed", Object.assign(new Error("closed"), { code: "P1017" }), "connection_error"],
        ["too many connections", driverError("53300"), "connection_error"],
        ["connection exception class 08", driverError("08006"), "connection_error"],
        ["admin shutdown", driverError("57P01"), "connection_error"],
        ["pool manager shutting down", Object.assign(new Error("restarting"), { code: "TENANT_POOL_SHUTTING_DOWN" }), "connection_error"],
        ["write attempted in a read-only transaction (25006)", driverError("25006"), "unknown"],
        ["plain error", new Error("boom"), "unknown"],
        ["null", null, "unknown"],
        ["string", "oops", "unknown"],
    ];
    for (const [name, error, expected] of table) it(`${name} -> ${expected}`, () => assert.equal(classifyTenantError(error), expected));

    it("survives a cyclic cause chain", () => {
        const a: any = new Error("a"); const b: any = new Error("b"); a.cause = b; b.cause = a;
        assert.equal(classifyTenantError(a), "unknown");
    });
});

/** A fake transaction that records every statement in order, like the real one would see them. */
const fakeTx = () => {
    const statements: { kind: "raw-unsafe" | "tagged"; sql: string; values: unknown[] }[] = [];
    const tx: any = {
        $executeRawUnsafe: async (sql: string) => { statements.push({ kind: "raw-unsafe", sql, values: [] }); return 0; },
        $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => { statements.push({ kind: "tagged", sql: strings.join("$?"), values }); return []; },
    };
    return { tx, statements };
};
const steppingClock = (start = 1_000_000) => { let t = start; return { now: () => t, advance: (ms: number) => { t += ms; } }; };

describe("PrismaTenantReadRunner: read-only first, a database-side timeout before every statement", () => {
    it("opens the transaction in the school's context, READ ONLY first, then set_config(statement_timeout, <ms>, local) before each statement", async () => {
        const clock = steppingClock(); const { tx, statements } = fakeTx(); const options: { maxWait: number; timeout: number }[] = [];
        let seenSchema = "", seenId = "";
        const runner = new PrismaTenantReadRunner(async (fn, o) => { options.push(o); return fn(tx); }, clock.now);
        const spec: TenantReadSpec<"students" | "staff"> = { metricKeys: ["students", "staff"], read: async (session) => {
            seenSchema = TenantContext.getSchema(); seenId = TenantContext.getSchoolId();
            const students = await session.run(async db => { statements.push({ kind: "tagged", sql: "STATEMENT-1", values: [] }); return db === tx ? 4 : -1; });
            clock.advance(300);
            const staff = await session.run(async () => { statements.push({ kind: "tagged", sql: "STATEMENT-2", values: [] }); return 2; });
            return { students, staff };
        } };
        const out = await runner.read(candidate(1), spec, { perSchoolTimeoutMs: 2_000, deadlineAt: clock.now() + 60_000 });

        assert.deepEqual(out, { students: 4, staff: 2 });
        assert.equal(seenSchema, schemaOf(1)); assert.equal(seenId, candidate(1).id);
        assert.deepEqual(statements.map(s => s.sql), [
            "SET TRANSACTION READ ONLY", "SELECT set_config('statement_timeout', $?, true)", "STATEMENT-1", "SELECT set_config('statement_timeout', $?, true)", "STATEMENT-2"]);
        assert.deepEqual(statements[1].values, ["2000"], "first statement gets the whole school budget, as a bound parameter (text), never interpolated");
        assert.deepEqual(statements[3].values, ["1700"], "second statement gets only what is left of the budget");
        assert.equal(options[0].maxWait, 2_000);
        assert.equal(options[0].timeout, 3_000, "client-side transaction timeout is a backstop AFTER the database timeout");
        assert.equal(TenantContext.getSafe(), null, "the school context does not outlive the read");
    });

    it("the request deadline caps the school's budget when it is nearer than the per-school timeout", async () => {
        const clock = steppingClock(); const { tx, statements } = fakeTx();
        const runner = new PrismaTenantReadRunner(async (fn) => fn(tx), clock.now);
        await runner.read(candidate(1), SPEC(async (s) => { await s.run(async () => 0); return { students: 0, staff: 0 }; }), { perSchoolTimeoutMs: 2_000, deadlineAt: clock.now() + 450 });
        assert.deepEqual(statements[1].values, ["450"]);
    });

    it("out of budget before a statement: that statement is NOT sent, and the failure is `timeout`", async () => {
        const clock = steppingClock(); const { tx, statements } = fakeTx();
        const runner = new PrismaTenantReadRunner(async (fn) => fn(tx), clock.now);
        const spec = SPEC(async (s) => { clock.advance(500); let sent = false; await s.run(async () => { sent = true; return 0; }); assert.equal(sent, false); return { students: 0, staff: 0 }; });
        await assert.rejects(runner.read(candidate(1), spec, { perSchoolTimeoutMs: 400, deadlineAt: clock.now() + 60_000 }), (e: unknown) => e instanceof TenantReadFailure && e.reason === "timeout");
        assert.deepEqual(statements.map(s => s.sql), ["SET TRANSACTION READ ONLY"], "no set_config and no query after the budget was gone");
    });

    it("a deadline that has already passed never opens a transaction", async () => {
        const clock = steppingClock(); let opened = 0;
        const runner = new PrismaTenantReadRunner(async (fn) => { opened++; return fn(fakeTx().tx); }, clock.now);
        await assert.rejects(runner.read(candidate(1), SPEC(), { perSchoolTimeoutMs: 2_000, deadlineAt: clock.now() }), (e: unknown) => e instanceof TenantReadFailure && e.reason === "timeout");
        assert.equal(opened, 0);
    });

    for (const bad of ["Bad-Name", "x; DROP SCHEMA public", "1abc", "UPPER", "a".repeat(64), "", "school_ok\n", null as any]) {
        it(`a schema name that fails the existing ^[a-z][a-z0-9_]*$ rule is refused before any context or transaction: ${JSON.stringify(String(bad).slice(0, 30))}`, async () => {
            let opened = 0;
            const runner = new PrismaTenantReadRunner(async (fn) => { opened++; return fn(fakeTx().tx); });
            await assert.rejects(runner.read({ id: "x", schemaName: bad, provisioned: true }, SPEC(), { perSchoolTimeoutMs: 1_000, deadlineAt: Date.now() + 5_000 }),
                (e: unknown) => e instanceof TenantReadFailure && e.reason === "schema_error");
            assert.equal(opened, 0);
        });
    }

    it("database/driver failures become one reason of the vocabulary and keep the cause for the server log only", async () => {
        const failing = (error: unknown) => new PrismaTenantReadRunner(async () => { throw error; });
        const limits = { perSchoolTimeoutMs: 1_000, deadlineAt: Date.now() + 5_000 };
        for (const [error, reason] of [[driverError("57014"), "timeout"], [prismaWrapped("P2021", driverError("42P01", "TableDoesNotExist")), "schema_error"],
            [Object.assign(new Error("busy"), { code: "TENANT_POOL_CAPACITY" }), "pool_capacity"], [driverError("08006"), "connection_error"], [new Error("x"), "unknown"]] as const) {
            await assert.rejects(failing(error).read(candidate(1), SPEC(), limits), (e: unknown) => { assert.ok(e instanceof TenantReadFailure); assert.equal(e.reason, reason); assert.equal(e.cause, error); return true; });
        }
    });

    it("a TenantReadFailure thrown by the reader passes through unchanged", async () => {
        const runner = new PrismaTenantReadRunner(async (fn) => fn(fakeTx().tx));
        const spec = SPEC(async () => { throw new TenantReadFailure("pool_capacity"); });
        await assert.rejects(runner.read(candidate(1), spec, { perSchoolTimeoutMs: 1_000, deadlineAt: Date.now() + 5_000 }), (e: unknown) => e instanceof TenantReadFailure && e.reason === "pool_capacity");
    });
});

describe("PrismaTenantPopulationSource: platform School records only, default population A", () => {
    const rows = [
        { id: "b", schemaName: "school_b", schemaProvisionedAt: new Date() },
        { id: "a", schemaName: null, schemaProvisionedAt: null },
        { id: "c", schemaName: "school_c", schemaProvisionedAt: null },
    ];
    /** A fake platform transaction runner that records every statement in order, like the real read-only transaction would see them. */
    const fakeTx = (over: { failAt?: "set" | "config" | "find"; failWith?: unknown } = {}) => {
        const events: any[] = []; const txOptions: any[] = [];
        const tx = {
            $executeRawUnsafe: async (sql: string) => { events.push(["exec", sql]); if (over.failAt === "set") throw over.failWith; return 0; },
            $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => { events.push(["query", strings.join("?"), ...values]); if (over.failAt === "config") throw over.failWith; return []; },
            school: { findMany: async (args: any) => { events.push(["findMany", args]); if (over.failAt === "find") throw over.failWith; return rows.filter(r => !args.where.id || args.where.id.in.includes(r.id)); } },
        };
        const transaction: PlatformTransactionRunner = async (fn, options) => { txOptions.push(options); return fn(tx); };
        return { transaction, events, txOptions };
    };

    it("asks for non-deleted active+suspended schools, ordered by id, selecting only id and schema fields; takes no input", async () => {
        const { transaction, events } = fakeTx();
        const list = await new PrismaTenantPopulationSource(transaction).listCandidates({ timeoutMs: 800 });
        assert.deepEqual(events[2][1], { where: { deletedAt: null, status: { in: ["active", "suspended"] } }, select: { id: true, schemaName: true, schemaProvisionedAt: true }, orderBy: { id: "asc" } });
        assert.deepEqual(list.map(c => [c.id, c.provisioned]), [["b", true], ["a", false], ["c", false]], "provisioned needs BOTH schemaName and schemaProvisionedAt");
    });

    it("every platform read is read-only FIRST, then sets a database-side statement_timeout (bound parameter, <= the budget), then reads", async () => {
        const { transaction, events, txOptions } = fakeTx();
        await new PrismaTenantPopulationSource(transaction).listCandidates({ timeoutMs: 800 });
        assert.deepEqual(events[0], ["exec", "SET TRANSACTION READ ONLY"]);
        assert.equal(events[1][0], "query");
        assert.match(events[1][1], /set_config\('statement_timeout', \?, true\)/);
        const ms = Number(events[1][2]); assert.ok(Number.isInteger(ms) && ms >= 1 && ms <= 800, `timeout ${ms} must be within the 800 ms budget`);
        assert.equal(events[2][0], "findMany");
        assert.equal(txOptions[0].maxWait, 800, "waiting for a connection is part of the same budget");
        assert.ok(txOptions[0].timeout > ms, "client-side timeout is only a backstop, after the database one");
    });

    it("no time left: nothing is sent to the database at all (no unbounded fallback)", async () => {
        const { transaction, events } = fakeTx();
        const src = new PrismaTenantPopulationSource(transaction);
        for (const timeoutMs of [0, -5, 0.4, Number.NaN]) {
            await assert.rejects(src.listCandidates({ timeoutMs }), (e: unknown) => e instanceof TenantReadFailure && e.reason === "timeout");
            await assert.rejects(src.stillUnchanged([{ id: "b", schemaName: "school_b", provisioned: true }], { timeoutMs }), (e: unknown) => e instanceof TenantReadFailure && e.reason === "timeout");
        }
        assert.equal(events.length, 0);
    });

    it("time spent waiting for a connection comes out of the same budget", async () => {
        const events: any[] = []; let now = 1_000;
        const tx = { $executeRawUnsafe: async () => 0, $queryRaw: async (_s: TemplateStringsArray, ...v: unknown[]) => { events.push(v[0]); return []; }, school: { findMany: async () => [] } };
        const transaction: PlatformTransactionRunner = async (fn) => { now += 300; return fn(tx); };       // 300 ms to get a connection
        await new PrismaTenantPopulationSource(transaction, undefined, () => now).listCandidates({ timeoutMs: 800 });
        assert.equal(events[0], "500");
        const late: PlatformTransactionRunner = async (fn) => { now += 900; return fn(tx); };              // connection arrives after the budget
        await assert.rejects(new PrismaTenantPopulationSource(late, undefined, () => now).listCandidates({ timeoutMs: 800 }), (e: unknown) => e instanceof TenantReadFailure && e.reason === "timeout");
    });

    it("a database timeout (57014) or pool failure on a platform read is classified, not leaked raw", async () => {
        const e57014 = Object.assign(new Error("canceling statement due to statement timeout"), { name: "DriverAdapterError", cause: { kind: "postgres", code: "57014" } });
        const { transaction } = fakeTx({ failAt: "find", failWith: e57014 });
        await assert.rejects(new PrismaTenantPopulationSource(transaction).listCandidates({ timeoutMs: 500 }), (e: unknown) => e instanceof TenantReadFailure && e.reason === "timeout");
    });

    it("stillUnchanged: same schema name, still provisioned and in the population; a missing or renamed school is not", async () => {
        const { transaction, events } = fakeTx();
        const src = new PrismaTenantPopulationSource(transaction);
        const before = [{ id: "b", schemaName: "school_b", provisioned: true }, { id: "c", schemaName: "school_c", provisioned: true }, { id: "gone", schemaName: "school_gone", provisioned: true }, { id: "b2", schemaName: "x", provisioned: true }];
        const unchanged = await src.stillUnchanged(before, { timeoutMs: 800 });
        assert.deepEqual([...unchanged], ["b"], "c lost its provisioning, `gone` and b2 are not in the table");
        assert.deepEqual(events[0], ["exec", "SET TRANSACTION READ ONLY"]);
        assert.deepEqual(events[2][1].where, { deletedAt: null, status: { in: ["active", "suspended"] }, id: { in: ["b", "c", "gone", "b2"] } });
        const n = events.length;
        assert.equal((await src.stillUnchanged([], { timeoutMs: 800 })).size, 0);
        assert.equal(events.length, n, "an empty check does not query");
    });
});
