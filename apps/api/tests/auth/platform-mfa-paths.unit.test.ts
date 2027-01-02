/* The two session paths that need a school: impersonation exchange and switch persona. */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { ExchangeImpersonationTokenUseCase } from "../../src/modules/auth/usecases/exchange-impersonation-token.usecase";
import { AuthController } from "../../src/modules/auth/controllers/auth.controller";
import { redisConnection } from "../../src/infrastructure/jobs/connection";

describe("MFA on school-side session paths", () => {
    // Importing the use cases opens connections; left open, the test process never exits.
    after(async () => {
        const { jobResources } = await import("../../src/infrastructure/jobs/lifecycle/resource-registry");
        await redisConnection.ping(); // let lazy start-up finish, so that closing does not interrupt it
        await jobResources.closeAll({ force: true, perCloseTimeoutMs: 3000 });
        redisConnection.disconnect();
        await (await import("../../src/infrastructure/database/prisma/prisma.client")).prisma.$disconnect();
    });
    const exchange = (ticketVersion: number | undefined, admin: { enrolled: boolean; version: number }) => {
        const issued: any[] = [];
        const uc = new ExchangeImpersonationTokenUseCase({
            mfaService:        { status: async () => admin },
            membershipService: { getActivePlatformMember: async () => ({ id: "pm" }), findById: async () => ({ id: "m1", userId: "u1", status: "active", persona: "STAFF" }) },
            userRepository:    { findById: async () => ({ id: "u1", isActive: true }) },
            authSessionService: { issue: async (p: any) => { issued.push(p); return { accessToken: "a", refreshToken: "r" }; } },
            authAuditService:  { record: async () => undefined },
            userMapper:        { toResponse: (u: any) => u },
        } as any);
        const original = redisConnection.getdel;
        (redisConnection as any).getdel = async () => JSON.stringify({ userId: "u1", schoolId: "s1", impersonatorId: "admin", membershipId: "m1", impersonatorMfaVersion: ticketVersion });
        return { issued, run: () => uc.execute("t", "s1", { ip: "x", userAgent: null }).finally(() => { redisConnection.getdel = original; }) };
    };

    it("exchange issues only while the ticket's MFA version is the administrator's current one", async () => {
        const ok = exchange(2, { enrolled: true, version: 2 });
        await ok.run();
        assert.deepEqual(ok.issued[0].proof, { kind: "impersonation", impersonatorVersion: 2 });
        for (const [version, admin] of [[1, { enrolled: true, version: 2 }], [undefined, { enrolled: true, version: 1 }], [1, { enrolled: false, version: 1 }]] as const) {
            const t = exchange(version, admin);
            await assert.rejects(t.run());
            assert.equal(t.issued.length, 0);
        }
    });

    it("an impersonation session cannot switch persona into an ordinary session", async () => {
        let called = false, error: any;
        const controller = new AuthController({ switchPersonaUseCase: { execute: async () => { called = true; } } } as any);
        await controller.switchPersona({ auth: { userId: "u1", impersonatedBy: "admin" }, schoolId: "s1", body: {}, get: () => null, socket: {} } as any, {} as any, (e: any) => { error = e; });
        assert.equal(called, false);
        assert.match(error.message, /profile is not available/i);
    });
});
