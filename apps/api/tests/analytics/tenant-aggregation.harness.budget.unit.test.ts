import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "fs";
import { join } from "path";
import { candidateFromEnv, evaluateCandidateBudget } from "../../scripts/lib/budget-preflight";
import type { DeploymentManifest } from "../../src/infrastructure/database/prisma/pool/connection-budget";

const manifestPath = join(__dirname, "..", "..", "config", "db-connection-budget.json");
const load = () => JSON.parse(readFileSync(manifestPath, "utf8")) as DeploymentManifest;

test("the committed pool settings (20 + 10x5) are accepted and the manifest file is not modified", () => {
    const before = readFileSync(manifestPath, "utf8");
    const v = evaluateCandidateBudget(load(), { publicPoolMax: 20, maxTenantPools: 10, tenantPoolMax: 5 });
    assert.equal(v.accepted, true); assert.equal(v.processWorstCase, 70); assert.equal(v.committedManifestOk, true);
    assert.equal(readFileSync(manifestPath, "utf8"), before);
});

test("24 pools x 2 connections (68) fits the api process budget of 70", () => {
    const v = evaluateCandidateBudget(load(), { publicPoolMax: 20, maxTenantPools: 24, tenantPoolMax: 2 });
    assert.equal(v.processWorstCase, 68); assert.equal(v.accepted, true);
});

test("a candidate above the process budget is rejected with a reason, never silently accepted", () => {
    const v = evaluateCandidateBudget(load(), { publicPoolMax: 20, maxTenantPools: 24, tenantPoolMax: 5 });
    assert.equal(v.accepted, false); assert.equal(v.processWorstCase, 140);
    assert.ok(v.errors.some(e => /processBudget/.test(e)));
});

test("invalid candidate values are rejected", () => {
    assert.equal(evaluateCandidateBudget(load(), { publicPoolMax: 20, maxTenantPools: 0, tenantPoolMax: 2 }).accepted, false);
    assert.equal(evaluateCandidateBudget(load(), { publicPoolMax: 20, maxTenantPools: 2.5, tenantPoolMax: 2 }).accepted, false);
});

test("the live database max_connections is checked against the harness process worst case plus its admin pool", () => {
    const ok = evaluateCandidateBudget(load(), { publicPoolMax: 20, maxTenantPools: 24, tenantPoolMax: 2 }, { liveMaxConnections: 100 });
    assert.equal(ok.live?.needed, 70); assert.equal(ok.live?.fits, true);
    const tight = evaluateCandidateBudget(load(), { publicPoolMax: 20, maxTenantPools: 24, tenantPoolMax: 2 }, { liveMaxConnections: 60 });
    assert.equal(tight.accepted, false); assert.equal(tight.live?.fits, false);
});

test("candidateFromEnv uses the runtime env names and falls back to defaults", () => {
    const d = { publicPoolMax: 20, maxTenantPools: 10, tenantPoolMax: 5 };
    assert.deepEqual(candidateFromEnv({}, d), d);
    assert.deepEqual(candidateFromEnv({ DB_TENANT_POOL_MAX_TENANTS: "24", DB_TENANT_POOL_CONNECTIONS: "2" }, d), { publicPoolMax: 20, maxTenantPools: 24, tenantPoolMax: 2 });
});
