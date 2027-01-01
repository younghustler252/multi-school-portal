/* R-05: the school time zone update hook (update-school.usecase.ts -> SchoolTimeZoneService.recordChange).
   Decision recorded for this stage: the hook is BEST-EFFORT. The school update is saved first; a failure to write the history row
   must not fail the request, is never swallowed silently (it is logged with the school id), and reports never rewrite the past
   because SchoolTimeZoneService.context() treats a zone the history has not caught up with as starting "now" (covered in
   timezone-and-defaults.test.ts). These tests pin that behaviour and the dependency wiring under Awilix PROXY. */
import { describe, it, afterEach, after, mock } from "node:test";
import assert from "node:assert/strict";
import { UpdateSchoolUseCase } from "../../src/modules/school/usecases/update-school.usecase";

const createdAt = new Date("2026-01-01T00:00:00Z");
const school = { id: "s1", email: "a@example.com", name: "A", timezone: "Africa/Lagos", createdAt, verificationStatus: "unverified" };

interface Calls { updated: Array<Record<string, unknown>>; audited: unknown[]; recorded: unknown[] }

const build = (recorder?: { recordChange: (i: never) => Promise<void> } | "absent") => {
    const calls: Calls = { updated: [], audited: [], recorded: [] };
    const deps: Record<string, unknown> = {
        schoolRepository: {
            findById: async () => school,
            findByEmail: async () => null,
            update: async (_id: string, data: Record<string, unknown>) => { calls.updated.push(data); return { ...school, ...data }; },
        },
        schoolMapper: { toResponse: (s: unknown) => s },
        auditService: { log: async (e: unknown) => { calls.audited.push(e); } },
    };
    if (recorder !== "absent") deps.schoolTimeZoneService = recorder ?? { recordChange: async (i: never) => { calls.recorded.push(i); } };
    return { useCase: new UpdateSchoolUseCase(deps as never), calls };
};

afterEach(() => mock.restoreAll());

describe("school time zone hook (R-05)", () => {
    it("a zone change is recorded with the previous zone, the new zone, the school's creation time and the actor", async () => {
        const { useCase, calls } = build();
        await useCase.execute("s1", "u1", { timezone: "Europe/London" } as never);
        assert.equal(calls.recorded.length, 1);
        const r = calls.recorded[0] as Record<string, unknown>;
        assert.equal(r.schoolId, "s1"); assert.equal(r.previousZone, "Africa/Lagos"); assert.equal(r.newZone, "Europe/London");
        assert.equal(r.changedById, "u1"); assert.equal((r.schoolCreatedAt as Date).getTime(), createdAt.getTime());
        assert.ok(r.at instanceof Date);
    });

    it("an update that does not change the zone never calls the recorder", async () => {
        const { useCase, calls } = build();
        await useCase.execute("s1", "u1", { name: "B" } as never);
        assert.equal(calls.recorded.length, 0);
        assert.equal(calls.updated.length, 1);
    });

    it("a zone sent unchanged is not a change and is not recorded", async () => {
        const { useCase, calls } = build();
        await useCase.execute("s1", "u1", { timezone: "Africa/Lagos" } as never);
        assert.equal(calls.recorded.length, 0);
        assert.equal(calls.updated.length, 0);
    });

    it("FAILURE PATH: the recorder throws -> the update is still saved and audited, the request succeeds, and the failure is logged (not hidden)", async () => {
        const errors = mock.method(console, "error", () => undefined);
        const { useCase, calls } = build({ recordChange: async () => { throw new Error("history table unavailable"); } });
        const result = await useCase.execute("s1", "u1", { timezone: "Europe/London" } as never) as unknown as Record<string, unknown>;
        assert.equal(result.timezone, "Europe/London", "the school update is returned to the caller");
        assert.deepEqual(calls.updated, [{ timezone: "Europe/London" }], "the school row was updated before the hook ran");
        assert.equal(calls.audited.length, 1, "the audit entry was written before the hook ran");
        assert.equal(errors.mock.callCount(), 1, "exactly one error is logged");
        const [message, context] = errors.mock.calls[0].arguments as [string, { schoolId: string; err: Error }];
        assert.match(message, /time zone change/);
        assert.equal(context.schoolId, "s1");
        assert.match(context.err.message, /history table unavailable/);
    });

    it("OPTIONAL DEPENDENCY, absent: a plain object without the service still updates the school and logs nothing", async () => {
        const errors = mock.method(console, "error", () => undefined);
        const { useCase, calls } = build("absent");
        await useCase.execute("s1", "u1", { timezone: "Europe/London" } as never);
        assert.equal(calls.updated.length, 1);
        assert.equal(errors.mock.callCount(), 0);
    });

    it("AWILIX PROXY: reading an unregistered dependency throws (so `?.` alone does not make it optional); the hook must still not fail the update", async () => {
        const { createContainer, InjectionMode, asValue, asClass } = await import("awilix");
        const c = createContainer({ injectionMode: InjectionMode.PROXY });
        const base = build();
        c.register({
            schoolRepository: asValue((base.useCase as never as { d: Record<string, unknown> }).d.schoolRepository),
            schoolMapper: asValue({ toResponse: (s: unknown) => s }),
            auditService: asValue({ log: async () => undefined }),
            useCase: asClass(UpdateSchoolUseCase).scoped(),
        });
        const errors = mock.method(console, "error", () => undefined);
        const uc = c.resolve<UpdateSchoolUseCase>("useCase");
        const out = await uc.execute("s1", "u1", { timezone: "Europe/London" } as never) as unknown as Record<string, unknown>;
        assert.equal(out.timezone, "Europe/London", "the update is not failed by a missing hook dependency");
        assert.equal(errors.mock.callCount(), 1, "the missing dependency is surfaced in the log instead of being ignored");
    });
});

describe("school time zone hook: real container wiring", () => {
    after(async () => {
        // importing the real container opens the Redis (BullMQ) connection and the database pools; release them so the process can exit
        const { disposeContainer } = await import("../../src/container");
        const { redisConnection } = await import("../../src/infrastructure/jobs/connection");
        await Promise.allSettled([disposeContainer(), Promise.resolve(redisConnection.disconnect())]);
    });

    it("the real container resolves updateSchoolUseCase (scoped) with the Analytics SchoolTimeZoneService injected", async () => {
        const { container, initContainer } = await import("../../src/container");
        initContainer();                       // the server does this at start-up; importing the module alone registers nothing
        const scope = container.createScope();
        const uc = scope.resolve("updateSchoolUseCase") as unknown as { d: { schoolTimeZoneService: { recordChange: unknown } } };
        const svc = container.resolve("schoolTimeZoneService");
        assert.equal(typeof uc.d.schoolTimeZoneService.recordChange, "function");
        assert.equal(uc.d.schoolTimeZoneService, svc, "same singleton, not a second instance");
    });
});
