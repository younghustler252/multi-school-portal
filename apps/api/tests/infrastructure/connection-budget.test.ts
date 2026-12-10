import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { evaluateDeploymentBudget, DeploymentManifest, computeConnectionBudget, maxTenantPoolsWithinBudget, processWorstCase } from "../../src/infrastructure/database/prisma/pool/connection-budget";
import { DEFAULT_POOL_SETTINGS, resolvePoolSettings } from "../../src/infrastructure/database/prisma/pool/pool.settings";

describe("connection budget (pure arithmetic)", () => {
    const d = DEFAULT_POOL_SETTINGS;
    it("worst case of one process = public pool + maxTenantPools x tenant pool size + extras", () => {
        assert.equal(processWorstCase({ publicPoolMax: 20, maxTenantPools: 10, tenantPoolMax: 5 }), 70);
        assert.equal(processWorstCase({ publicPoolMax: 20, maxTenantPools: 10, tenantPoolMax: 5, extraConnections: 4 }), 74);
        assert.equal(processWorstCase(d), 20 + d.maxTenantPools * d.tenantPoolMax, "the shipped defaults");
    });
    it("sums every kind of process (API replicas, workers, migration jobs) and compares with what the database can give", () => {
        const group = (name: string, replicas: number, maxTenantPools: number, extra = 0) => ({ name, replicas, publicPoolMax: 20, maxTenantPools, tenantPoolMax: 5, extraConnections: extra });
        const r = computeConnectionBudget({ postgresMaxConnections: 300, reservedConnections: 20,
            groups: [group("api", 3, 10), group("worker", 2, 8), group("migration", 1, 0, 2)] });
        assert.deepEqual(r.groups.map(g => [g.name, g.perProcessWorstCase, g.totalWorstCase]), [["api", 70, 210], ["worker", 60, 120], ["migration", 22, 22]]);
        assert.equal(r.totalWorstCase, 352); assert.equal(r.available, 280); assert.equal(r.headroom, -72); assert.equal(r.withinBudget, false);
        const fits = computeConnectionBudget({ postgresMaxConnections: 400, reservedConnections: 20, groups: [group("api", 3, 10), group("worker", 2, 8)] });
        assert.equal(fits.withinBudget, true); assert.equal(fits.headroom, 380 - 330);
    });
    it("suggests the largest maxTenantPools that still fits, and 0 when even the public pools do not fit", () => {
        // 280 available; 3 api + 2 worker = 5 processes with a public pool of 20 each = 100 fixed -> 180 left -> 180 / (5 x 5) = 7
        assert.equal(maxTenantPoolsWithinBudget({ postgresMaxConnections: 300, reservedConnections: 20, tenantPoolMax: 5, fixedConnections: 100, processes: 5 }), 7);
        assert.equal(maxTenantPoolsWithinBudget({ postgresMaxConnections: 100, reservedConnections: 20, tenantPoolMax: 5, fixedConnections: 100, processes: 5 }), 0);
    });
    it("the worked example in docs/backend/DATABASE_CONNECTIONS.md gives exactly the numbers printed there", () => {
        const api = (replicas: number, maxTenantPools: number) => ({ name: "api", replicas, publicPoolMax: 20, maxTenantPools, tenantPoolMax: 5 });
        const worker = { name: "worker", replicas: 1, publicPoolMax: 20, maxTenantPools: 16, tenantPoolMax: 5, extraConnections: 4 };
        const migration = { name: "migration", replicas: 1, publicPoolMax: 0, maxTenantPools: 0, tenantPoolMax: 5, extraConnections: 3 };
        const budget = (groups: any[]) => computeConnectionBudget({ postgresMaxConnections: 300, reservedConnections: 20, groups });
        const base = budget([api(3, 10), worker, migration]);
        assert.deepEqual(base.groups.map(g => g.totalWorstCase), [210, 104, 3]);
        assert.equal(base.totalWorstCase, 317); assert.equal(base.available, 280); assert.equal(base.headroom, -37); assert.equal(base.withinBudget, false);
        assert.equal(budget([api(2, 10), worker, migration]).totalWorstCase, 247);          // 2 API replicas: within budget
        assert.equal(budget([api(2, 10), worker, migration]).withinBudget, true);
        assert.equal(budget([api(3, 7),  worker, migration]).totalWorstCase, 272);          // 7 pools: within budget
        assert.equal(budget([api(3, 7),  worker, migration]).withinBudget, true);
        assert.equal(budget([api(3, 5),  worker, migration]).totalWorstCase, 242);          // 5 pools: within budget
        assert.equal(budget([api(3, 5),  worker, migration]).withinBudget, true);
    });
    it("refuses nonsense instead of computing a misleading answer", () => {
        assert.throws(() => computeConnectionBudget({ postgresMaxConnections: 0, reservedConnections: 0, groups: [] }));
        assert.throws(() => computeConnectionBudget({ postgresMaxConnections: 100, reservedConnections: -1, groups: [] }));
        assert.throws(() => computeConnectionBudget({ postgresMaxConnections: 100, reservedConnections: 0, groups: [{ name: "x", replicas: 1.5, publicPoolMax: 1, maxTenantPools: 1, tenantPoolMax: 1 }] }));
    });
});

describe("pool settings", () => {
    it("defaults keep today's pool sizes (public 20, tenant 5) and add bounds", () => {
        const s = resolvePoolSettings({ databaseUrl: "postgresql://x" });
        assert.equal(s.publicPoolMax, 20); assert.equal(s.tenantPoolMax, 5);
        assert.ok(s.maxTenantPools >= 1 && s.connectionTimeoutMs > 0, "a connection wait is bounded (pg's own default waits forever)");
    });
    it("rejects bad values with a clear message", () => {
        assert.throws(() => resolvePoolSettings({ databaseUrl: "postgresql://x", maxTenantPools: 0 }), /maxTenantPools/);
        assert.throws(() => resolvePoolSettings({ databaseUrl: "postgresql://x", idleTtlMs: 1.5 }), /idleTtlMs/);
        assert.throws(() => resolvePoolSettings({ databaseUrl: "postgresql://x", maxTenantPools: 50, maxCachedClients: 10 }), /maxCachedClients/);
    });
});

describe("connection budget is enforced at startup, not only documented", () => {
    const url = "postgresql://x/y";
    it("refuses settings whose worst case (public + tenant pools + extras) exceeds the process budget", () => {
        // 20 + 10 x 5 = 70
        assert.throws(() => resolvePoolSettings({ databaseUrl: url, processConnectionBudget: 69 }), /budget exceeded.*70.*69/i);
        assert.doesNotThrow(() => resolvePoolSettings({ databaseUrl: url, processConnectionBudget: 70 }), "exactly at the budget is allowed");
    });
    it("counts connections opened outside the managed pools", () => {
        assert.throws(() => resolvePoolSettings({ databaseUrl: url, processConnectionBudget: 70, extraConnections: 4 }), /74/);
        assert.doesNotThrow(() => resolvePoolSettings({ databaseUrl: url, processConnectionBudget: 74, extraConnections: 4 }));
    });
    it("a lower tenant pool count brings a process back inside the budget; nonsense values are refused", () => {
        assert.doesNotThrow(() => resolvePoolSettings({ databaseUrl: url, processConnectionBudget: 40, maxTenantPools: 4 }));   // 20 + 20
        assert.throws(() => resolvePoolSettings({ databaseUrl: url, extraConnections: -1 }), /extraConnections/);
        assert.throws(() => resolvePoolSettings({ databaseUrl: url, processConnectionBudget: 0 }), /processConnectionBudget/);
    });
    it("no budget set means no check (the default stays unchanged)", () => {
        assert.doesNotThrow(() => resolvePoolSettings({ databaseUrl: url, maxTenantPools: 500, maxCachedClients: 500 }));
    });
});

describe("deployment-wide budget gate (config/db-connection-budget.json)", () => {
    const manifest = JSON.parse(readFileSync(join(process.cwd(), "config", "db-connection-budget.json"), "utf8")) as DeploymentManifest;
    const d = DEFAULT_POOL_SETTINGS;
    const group = (over: Record<string, unknown> = {}) => ({ name: "api", kind: "api" as const, replicas: 2, rollingSurge: 1, publicPoolMax: 20, maxTenantPools: 10, tenantPoolMax: 5, extraConnections: 0, processBudget: 70, ...over });
    const reserved = { superuser: 3, backupAndRestore: 10, adminSessions: 10, monitoring: 5 };

    it("the committed manifest satisfies the budget (this is what CI and the deploy gate run)", () => {
        const report = evaluateDeploymentBudget(manifest);
        assert.deepEqual(report.errors, []);
        assert.ok(report.headroom >= 0);
    });
    it("counts the rolling-deploy overlap: the same replicas fit without a surge and fail with one", () => {
        const base = { postgresMaxConnections: 300, reserved, groups: [group({ replicas: 3, rollingSurge: 0 })] };      // 3 x 70 = 210 <= 272
        assert.equal(evaluateDeploymentBudget(base).ok, true);
        const surged = { ...base, groups: [group({ replicas: 3, rollingSurge: 2 })] };                                  // 5 x 70 = 350 > 272
        const r = evaluateDeploymentBudget(surged);
        assert.equal(r.ok, false); assert.equal(r.committed, 350); assert.match(r.errors.join(), /350.*272/);
    });
    it("fails when a group's configured pools exceed the ceiling it is deployed with", () => {
        const r = evaluateDeploymentBudget({ postgresMaxConnections: 1000, reserved, groups: [group({ maxTenantPools: 12 })] });   // 20 + 60 = 80 > 70
        assert.equal(r.ok, false); assert.match(r.errors.join(), /80.*processBudget is 70/);
    });
    it("makes backup/restore and admin sessions part of the reserve: every part must be declared", () => {
        const r = evaluateDeploymentBudget({ postgresMaxConnections: 300, reserved: { ...reserved, backupAndRestore: 0 }, groups: [group()] });
        assert.equal(r.ok, false); assert.match(r.errors.join(), /backupAndRestore/);
        assert.equal(evaluateDeploymentBudget({ postgresMaxConnections: 300, reserved, groups: [group(), group()] }).ok, false, "a duplicated group is refused");
    });
    it("the manifest matches what the code actually does, so a default cannot change without the gate noticing", () => {
        const byKind = (k: string) => manifest.groups.find(g => g.kind === k)!;
        assert.equal(byKind("api").publicPoolMax, d.publicPoolMax);  assert.equal(byKind("api").tenantPoolMax, d.tenantPoolMax);
        assert.equal(byKind("api").maxTenantPools, d.maxTenantPools);
        assert.equal(byKind("worker").extraConnections, 2 * 2, "provisioning concurrency 2 x DB_PROVISION_POOL_MAX default 2");
        assert.equal(byKind("maintenance-script").extraConnections, 3, "DB_SCRIPT_POOL_MAX default");
        assert.ok(byKind("maintenance-script").publicPoolMax >= d.publicPoolMax, "scripts import the public Prisma client (pool max 20), so they are classified with it");
    });
    it("every maintenance script that imports the Prisma client is covered by that classification, and uses DB_SCRIPT_POOL_MAX (no literal)", () => {
        const dir = join(process.cwd(), "scripts");
        for (const f of readdirSync(dir).filter(n => n.endsWith(".ts"))) {
            const text = readFileSync(join(dir, f), "utf8");
            if (!text.includes("createBoundedPool")) continue;
            if (f === "check-connection-budget.ts") continue;               // its pool is the one-connection budget check
            assert.match(text, /purpose: "script", max: env\.unmanagedPools\.scriptPoolMax/, `${f} must size its pool from DB_SCRIPT_POOL_MAX`);
            assert.doesNotMatch(text, /createBoundedPool\([^)]*max: \d/, `${f} has a literal pool size`);
        }
    });
    it("production refuses to start without DB_PROCESS_CONNECTION_BUDGET, and starts with it", () => {
        const run = (extra: Record<string, string>) => spawnSync(process.execPath,
            ["--import", "tsx", "--import", "./tests/setup/env.ts", "--import", "./tests/helpers/force-production-env.ts", "-e", "import('./src/config/env').then(m => console.log('BUDGET=' + m.env.databasePool.processConnectionBudget))"],
            { cwd: process.cwd(), env: { ...process.env, ...extra }, encoding: "utf8", timeout: 60_000 });
        const missing = run({});
        assert.notEqual(missing.status, 0); assert.match(missing.stderr, /DB_PROCESS_CONNECTION_BUDGET is required in production/);
        const present = run({ TEST_KEEP_BUDGET: "1", DB_PROCESS_CONNECTION_BUDGET: "70" });
        assert.equal(present.status, 0, present.stderr); assert.match(present.stdout, /BUDGET=70/);
    });
});
