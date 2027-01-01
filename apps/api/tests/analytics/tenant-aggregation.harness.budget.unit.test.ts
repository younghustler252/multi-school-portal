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

test("trimEvidence drops raw arrays but keeps cold/warm runs, percentiles and verdicts", async () => {
    const { trimEvidence } = await import("../../scripts/tenant-aggregation-harness");
    const raw = { latencyMs: { n: 3, p50: 5, all: [9, 4, 5] }, poolPressure: [1, 2], perRun: [{}], evaluation: { verdict: "threshold_failed" },
        load: { phases: [{ kind: "treatment", poolSamples: [1, 2, 3], pool: { peak: 1 } }], errorRate: { deltaPp: 0 } } };
    const out = trimEvidence(raw) as any;
    assert.deepEqual(out.latencyMs, { n: 3, p50: 5, coldFirstRunMs: 9, warmRunsMs: [4, 5] });
    assert.equal(out.poolPressure, undefined); assert.equal(out.perRun, undefined);
    assert.equal(out.evaluation.verdict, "threshold_failed");
    assert.equal(out.load.phases[0].poolSamples, undefined); assert.equal(out.load.phases[0].poolSampleCount, 3); assert.equal(out.load.phases[0].pool.peak, 1);
    assert.equal(raw.latencyMs.all.length, 3, "the input is not mutated");
});
