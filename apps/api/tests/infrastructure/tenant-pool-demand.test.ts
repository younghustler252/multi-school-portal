/*
| The most school schemas the worker can work in at the same moment (#225 review), and what the invitation workers add to it: nothing.
|   non-sweep jobs that can use a tenant pool (one school each)  +  the sweep gate's K (shared by ALL sweeps, invitation reconciliation included)
| auth-welcome reads only the public database. The bound is ABOVE the worker's 16 pools; that was already true before R4.1.2.
| No database or Redis: the real service, gate and inventory with stand-ins for storage.
*/
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SweepGate } from "../../src/infrastructure/jobs/sweep/sweep-gate";
import { DEFAULT_SWEEP_TENANT_CONCURRENCY } from "../../src/infrastructure/jobs/sweep/sweep-settings";
import { TenantPoolCapacityError } from "../../src/infrastructure/database/prisma/pool/managed-pg-adapter";
import { workerArithmetic } from "../helpers/worker-inventory";

const tick = () => new Promise(r => setImmediate(r));

async function service(onSchoolLookup: () => void) {
    const { InviteReconciliationService } = await import("../../src/modules/auth/services/invite-reconciliation.service");
    const touched = { released: 0 };
    const sut = new InviteReconciliationService({
        prismaClient: { school: { findFirst: async () => { onSchoolLookup(); return null; } } },
        inviteRepository: {
            findAbandonedClaimed: async () => [],
            findAbandonedUserReady: async () => [{ id: "i1", schoolId: "s1", claimToken: "t" }],
            releaseAbandonedClaim: async () => { touched.released++; return true; },
        },
        inviteClaimService: {}, membershipService: {}, inviteTenantAcceptanceService: {}, invitePublicFinalizationService: {},
    } as never);
    return { sut, touched };
}
const calm = () => ({ capacityWaiters: 0, connectionsWaiting: 0 });

describe("worker tenant-pool demand", () => {
    it("is at most 15 ordinary jobs plus the shared sweep gate (19), and the invitation workers are outside the 15", () => {
        const a = workerArithmetic();
        assert.equal(a.competingAtOnce + DEFAULT_SWEEP_TENANT_CONCURRENCY, 19);
        const competing = a.competing.map(e => e.file);
        assert.ok(!competing.includes("invite-reconciliation.worker.ts") && !competing.includes("auth-welcome.worker.ts"));
        const processor = readFileSync(join(process.cwd(), "src/infrastructure/jobs/sweep/invite-reconciliation-processor.ts"), "utf8");
        assert.match(processor, /gate: getSweepRuntime\(\)\.gate/);
    });

    it("invitation reconciliation starts no school work while other sweeps hold every gate slot", async () => {
        let lookups = 0;
        const { sut } = await service(() => { lookups++; });
        const gate = new SweepGate(DEFAULT_SWEEP_TENANT_CONCURRENCY);
        const releases: Array<() => void> = [];
        const held = Array.from({ length: gate.capacity }, () => gate.run(() => new Promise<void>(r => releases.push(r))));
        const run = sut.run({ gate, pressure: calm, pressureMaxWaitMs: 0 });
        for (let i = 0; i < 20; i++) await tick();
        assert.equal(lookups, 0);
        assert.equal(gate.snapshot().waiting, 1);
        releases.shift()!();
        await run;
        assert.equal(lookups, 1);
        releases.forEach(r => r());
        await Promise.all(held);
    });

    it("a full pool after takeover defers the candidate without failing or compensating; the recurring sweep retries after lease expiry", async () => {
        let takeovers = 0;
        let tenantStepCalls = 0;
        const { InviteReconciliationService } = await import("../../src/modules/auth/services/invite-reconciliation.service");
        const sut = new InviteReconciliationService({
            prismaClient: { school: { findFirst: async () => ({ schemaName: "school_s1" }) } },
            inviteRepository: {
                findAbandonedClaimed: async () => [],
                findAbandonedUserReady: async () => [{ id: "i1", schoolId: "s1", claimToken: "t" }],
                findById: async () => ({ id: "i1", schoolId: "s1", persona: "STAFF", personaEntityId: "p1", roleId: "r1", sentById: "u1" }),
                releaseAbandonedClaim: async () => { throw new Error("must not compensate USER_READY"); },
            },
            inviteClaimService: { takeOverAbandoned: async () => { takeovers++; return { inviteId: "i1", claimToken: "new-lease" }; } },
            membershipService: { getRole: async () => { throw new TenantPoolCapacityError(5000, 16); } },
            inviteTenantAcceptanceService: { execute: async () => { tenantStepCalls++; } },
            invitePublicFinalizationService: { execute: async () => { throw new Error("must not finalize while capacity is unavailable"); } },
        } as never);
        const report = await sut.run({ gate: new SweepGate(1), pressure: calm, pressureMaxWaitMs: 0 });
        assert.equal(takeovers, 1);
        assert.equal(tenantStepCalls, 0);
        assert.equal(report.deferredCapacity, 1);
        assert.equal(report.failed, 0);
        assert.equal(report.completed, 0);
    });;
});
