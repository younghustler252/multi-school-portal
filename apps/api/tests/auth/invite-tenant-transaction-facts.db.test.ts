/* R4.1.2B: facts about the tenant transaction machinery P3 relies on (task section 3: "confirm transaction timeout behaviour and nested
   transaction shim behaviour, especially founding-staff creation"), proved on a real schema. */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { dbTestsEnabled, skipReason, createTestSchool, mainBranchId, TestSchool } from "../helpers/test-database";

describe("tenant transaction facts relied on by P3 (real PostgreSQL schema)", { skip: dbTestsEnabled ? false : skipReason }, () => {
    let school: TestSchool;
    let pg: typeof import("../../src/infrastructure/database/prisma/prisma.client");
    before(async () => { school = await createTestSchool(); pg = await import("../../src/infrastructure/database/prisma/prisma.client"); await school.run(async () => { await mainBranchId(pg.getTenantClient()); }); });
    after(async () => { await school?.drop(); });

    it("a transaction that outlives its timeout is aborted and ROLLED BACK entirely (nothing committed after the deadline)", async () => {
        await assert.rejects(() => school.run(() => pg.withTenantTransaction(async () => {
            await pg.getTenantClient().numberSequence.create({ data: { key: "timeout-probe" } });
            await pg.getTenantClient().$executeRawUnsafe(`SELECT pg_sleep(1.5)`);
            await pg.getTenantClient().numberSequence.create({ data: { key: "timeout-probe-2" } });
        }, { timeout: 400, maxWait: 2000 })), /transaction|timeout|closed|expired/i);
        assert.equal(await school.run(() => pg.getTenantClient().numberSequence.count({ where: { key: { startsWith: "timeout-probe" } } })), 0);
    });

    it("withTenantTransaction defaults are 5 s wait / 20 s run, and P3 passes its own explicit values", async () => {
        const { readFileSync } = await import("node:fs");
        assert.match(readFileSync("src/infrastructure/database/prisma/prisma.client.ts", "utf8"), /maxWait: options\.maxWait \?\? 5_000,\s*timeout: options\.timeout \?\? 20_000/);
        const K = await import("../../src/modules/auth/domain/invite-recovery.constants");
        assert.equal(K.INVITE_P3_TX_TIMEOUT_MS, 15_000); assert.equal(K.INVITE_P3_TX_MAX_WAIT_MS, 5_000);
    });

    it("a $transaction opened by code running INSIDE withTenantTransaction joins it (nested shim): the legacy founding-staff path rolls back with the outer transaction, sequence included", async () => {
        const { MembershipService } = await import("../../src/modules/auth/services/membership.service");
        const users = new Map<string, any>([["u-founder", { firstName: "Fiona", lastName: "Founder", email: "f@example.test", phone: null }]]);
        const svc = new MembershipService({ prismaClient: { user: { findUnique: async ({ where }: any) => users.get(where.id) ?? null } } as any, urlService: {} as any });
        const count = () => school.run(async () => { const d = pg.getTenantClient(); return JSON.stringify([await d.staff.count(), await d.staffBranch.count(), (await d.numberSequence.findMany()).map(s => s.nextValue)]); });
        const before = await count();
        await assert.rejects(() => school.run(() => pg.withTenantTransaction(async () => {
            await svc.linkPersonaEntity("STAFF", null, "u-founder", "school_admin");     // opens its own db.$transaction internally
            throw new Error("outer failure after founding staff");
        })), /outer failure/);
        assert.equal(await count(), before, "Staff, StaffBranch and the sequence increment all rolled back with the outer transaction");
        await school.run(() => pg.withTenantTransaction(async () => { await svc.linkPersonaEntity("STAFF", null, "u-founder", "school_admin"); }));
        assert.notEqual(await count(), before, "and it commits with the outer transaction when that succeeds");
    });
});
