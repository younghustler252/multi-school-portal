import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { TenantPoolManager } from "../../src/infrastructure/database/prisma/pool/tenant-pool-manager";
import { resolvePoolSettings } from "../../src/infrastructure/database/prisma/pool/pool.settings";
import { summarizePoolMetrics } from "../../src/infrastructure/database/prisma/pool/pool-health";

describe("health endpoint pool summary (R0.5 metrics)", () => {
    const manager = new TenantPoolManager<{ $disconnect(): Promise<void> }>(resolvePoolSettings({ databaseUrl: "postgresql://x/y" }), () => ({ $disconnect: async () => undefined }));
    manager.getClient("school_secret_name");                      // a tenant exists in the cache
    manager.counters.recordAcquire(10, null); manager.counters.recordAcquire(30, null);
    manager.counters.recordAcquire(5, new Error("timeout exceeded when trying to connect"));
    manager.counters.recordAcquire(7, new Error("ECONNREFUSED"));
    manager.counters.recordCapacityWait(100); manager.counters.capacityTimeouts = 2; manager.counters.closeTimeouts = 1; manager.counters.closeFailures = 3;
    const summary = summarizePoolMetrics(manager.snapshot());

    it("exposes acquisition count, average and max wait, timeouts and connection errors", () => {
        assert.deepEqual(summary.tenant.acquisition, { count: 4, avgMs: 13, maxMs: 30, timeouts: 1, connectionErrors: 1 });
        assert.deepEqual(summary.public.acquisition, { count: 0, avgMs: 0, maxMs: 0, timeouts: 0, connectionErrors: 0 });
    });
    it("exposes capacity waits and the close lifecycle, and keeps the earlier fields", () => {
        assert.deepEqual(summary.tenant.capacity, { waiters: 0, waits: 1, avgWaitMs: 100, maxWaitMs: 100, timeouts: 2 });
        assert.equal(summary.tenant.lifecycle.closeTimeouts, 1); assert.equal(summary.tenant.lifecycle.closeFailures, 3);
        assert.equal(summary.maxTenantPools, 10); assert.equal(typeof summary.tenantConnections.total, "number");
    });
    it("contains aggregate numbers only: no school or schema names", () => {
        assert.doesNotMatch(JSON.stringify(summary), /school_secret_name/);
    });
});
