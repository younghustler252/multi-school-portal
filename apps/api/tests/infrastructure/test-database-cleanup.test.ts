import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { createServer, type AddressInfo } from "node:net";
import { Pool } from "pg";
import { cleanupAll } from "../helpers/cleanup";
import { createTestSchool, dbTestsEnabled, skipReason, testDatabaseUrl } from "../helpers/test-database";

describe("createTestSchool failure cleanup", { skip: dbTestsEnabled ? false : skipReason }, () => {
    it("drops the half-built schema when a tenant migration fails, and reports the migration error", async () => {
        const dir = mkdtempSync(join(tmpdir(), "broken-migrations-"));
        const add = (name: string, sql: string) => { mkdirSync(join(dir, name)); writeFileSync(join(dir, name, "migration.sql"), sql); };
        add("001_ok", `CREATE TABLE "Partial" (id int);`);
        add("002_broken", `BEGIN; SELECT * FROM "NoSuchTable";`);   // fails inside an open transaction
        let schema = "";
        try {
            await assert.rejects(createTestSchool({ migrationsDir: dir, onSchemaCreated: n => { schema = n; } }), /NoSuchTable/);
            assert.match(schema, /^test_school_[0-9a-f]{10}$/, "the schema was created before the failure");
            const pool = new Pool({ connectionString: testDatabaseUrl, max: 1 });   // guarded by createTestSchool above
            try { assert.equal((await pool.query(`SELECT 1 FROM pg_namespace WHERE nspname = $1`, [schema])).rowCount, 0); }
            finally { await pool.end(); }
        } finally { rmSync(dir, { recursive: true, force: true }); }
    });
});

/** Executes a test file directly, the way `test:s6-6` does. */
function runFile(file: string, env: Record<string, string> = {}): Promise<{ code: number | null; output: string }> {
    const childEnv: NodeJS.ProcessEnv = { ...process.env, ...env };
    delete childEnv.NODE_TEST_CONTEXT;   // otherwise the child reports to this runner instead of behaving like a shell command
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ["--import", "tsx", "--import", "./tests/setup/env.ts", file], { env: childEnv, timeout: 90_000 });
        let output = "";
        child.stdout.on("data", d => { output += d; });
        child.stderr.on("data", d => { output += d; });
        child.on("error", reject);
        child.on("close", code => resolve({ code, output }));
    });
}

describe("test:s6-6 process behaviour", () => {
    it("refuses an unapproved database without opening a single connection", async () => {
        let connections = 0;
        const server = createServer(socket => { connections++; socket.destroy(); });
        await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
        const url = `postgresql://u:p@127.0.0.1:${(server.address() as AddressInfo).port}/schoolos_test`;   // not the approved port
        try {
            const run = await runFile("tests/analytics/s6-6-integrated.verify.ts", { TEST_DATABASE_URL: url });
            assert.equal(run.code, 1, run.output);
            assert.match(run.output, /Refusing to use this database/);
            assert.equal(connections, 0);
        } finally { server.close(); }
    });

    it("exits non-zero when only the teardown fails", async () => {
        const run = await runFile("tests/helpers/failing-teardown.fixture.ts");
        assert.equal(run.code, 1, run.output);
        assert.match(run.output, /SECOND STEP RAN/);
        assert.match(run.output, /drop one failed: INJECTED/);
        assert.match(run.output, /left behind: schema one/);
    });
});

describe("cleanupAll", () => {
    const exitCode = process.exitCode;
    afterEach(() => { process.exitCode = exitCode; });   // these cases fail a cleanup on purpose
    const step = (label: string, ran: string[], fail = false) => ({ label, run: async () => { ran.push(label); if (fail) throw new Error("boom"); } });

    it("attempts every step and the leftover check after a failure, then reports both", async () => {
        const ran: string[] = [];
        await assert.rejects(
            cleanupAll([step("a", ran), step("b", ran, true), step("c", ran)], async () => { ran.push("check"); return ["schema b"]; }),
            (e: Error) => /b failed: boom/.test(e.message) && /left behind: schema b/.test(e.message),
        );
        assert.deepEqual(ran, ["a", "b", "c", "check"]);
    });

    it("fails when the leftover check cannot run, and passes when everything is gone", async () => {
        await assert.rejects(cleanupAll([], async () => { throw new Error("no connection"); }), /leftover check failed: no connection/);
        await cleanupAll([step("a", [])], async () => []);
    });
});
