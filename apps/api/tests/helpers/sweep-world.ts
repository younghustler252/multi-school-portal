/*
| R0.6 TEST WORLD: a handful of REAL schools in the test PostgreSQL (each its own schema with every tenant table), registered in
| public."School" the way provisioning registers them, with the real DI container, real repositories and the real sweep use cases.
| Nothing about the database or the use cases is faked. Because many test files share one test database, every sweep here is run over a
| WINDOW of ids reserved for these tests (the real keyset query still runs; only rows outside the window are ignored).
*/
import { randomBytes, randomUUID } from "crypto";
import { asValue } from "awilix";
import { createTestSchool, TestSchool } from "./test-database";

export const RESERVED = "aaaaaaaa-0000-4000-8000-";
export const sid = (n: number): string => `${RESERVED}${n.toString(16).padStart(12, "0")}`;
export const LOW = sid(0);

/** Test files run in parallel against one database, so each file that builds a world uses its OWN window of ids. Window 0 is the original one (the exports above). */
export const windowIds = (window: number) => {
    const reserved = `aaaaaaaa-${window.toString(16).padStart(4, "0")}-4000-8000-`;
    const idOf = (n: number): string => `${reserved}${n.toString(16).padStart(12, "0")}`;
    return { reserved, sid: idOf, low: idOf(0) };
};

export interface SweepWorld {
    healthy: Array<{ id: string; name: string; school: TestSchool }>;
    late: { id: string; schemaName: string };
    ids: { healthy: string[]; late: string; ineligible: string[] };
    /** The id helpers of this world's window (see windowIds). */
    sid: (n: number) => string;
    realRepo: any;
    /** The real school repository, with its keyset pages cut off after `high` (ids from other test files are never seen). */
    windowed(high: string): any;
    /** Makes the "late" school's schema exist (its public row has pointed at it since the start). Returns the school so it can be dropped. */
    createLateSchema(): Promise<TestSchool>;
    outbox(schoolIndex: number): { ids: string[] };
    cleanup(): Promise<void>;
    prisma: any;
}

export async function buildSweepWorld(opts: { healthy?: number; outboxRowsPerSchool?: number; idWindow?: number } = {}): Promise<SweepWorld> {
    const win = windowIds(opts.idWindow ?? 0);
    const sid = win.sid, LOW = win.low;
    const { prisma } = await import("../../src/infrastructure/database/prisma/prisma.client");
    const { container, initContainer } = await import("../../src/container");
    initContainer();
    const realRepo = container.resolve<any>("schoolRepository");
    const count = opts.healthy ?? 5, rows = opts.outboxRowsPerSchool ?? 3;

    const healthy: SweepWorld["healthy"] = [];
    for (let i = 1; i <= count; i++) {
        const school = await createTestSchool();
        const id = sid(i * 0x10);
        await prisma.school.create({ data: { id, name: `Sweep Test ${i}`, subdomain: `sweep-${randomBytes(4).toString("hex")}-${i}`, email: `sweep-${i}-${randomBytes(3).toString("hex")}@school.test`, schemaName: school.schemaName, schemaProvisionedAt: new Date(), isActive: true } });
        healthy.push({ id, name: `Sweep Test ${i}`, school });
    }
    const lateSchemaName = `test_school_late_${randomBytes(5).toString("hex")}`;
    const lateId = sid((count + 1) * 0x10);
    await prisma.school.create({ data: { id: lateId, name: "Sweep Test late", subdomain: `sweep-late-${randomBytes(4).toString("hex")}`, email: `late-${randomBytes(3).toString("hex")}@school.test`, schemaName: lateSchemaName, schemaProvisionedAt: new Date(), isActive: true } });

    // Schools the sweeps must NOT touch: switched off / schema never built / no schema name
    const ineligible = [sid((count + 2) * 0x10), sid((count + 3) * 0x10), sid((count + 4) * 0x10)];
    const base = (n: number, extra: object) => ({ name: `Sweep Test off ${n}`, subdomain: `sweep-off-${n}-${randomBytes(4).toString("hex")}`, email: `off-${n}-${randomBytes(3).toString("hex")}@school.test`, ...extra });
    await prisma.school.create({ data: { id: ineligible[0], ...base(1, { schemaName: `test_school_off_${randomBytes(3).toString("hex")}`, schemaProvisionedAt: new Date(), isActive: false }) } });
    await prisma.school.create({ data: { id: ineligible[1], ...base(2, { schemaName: `test_school_off_${randomBytes(3).toString("hex")}`, schemaProvisionedAt: null, isActive: true }) } });
    await prisma.school.create({ data: { id: ineligible[2], ...base(3, { schemaName: null, schemaProvisionedAt: new Date(), isActive: true }) } });

    // Real audit events waiting in each healthy school's own outbox, marked with the school they belong to
    const outboxIds: string[][] = [];
    const outboxRepo = container.resolve<any>("auditOutboxRepository");
    for (let i = 0; i < healthy.length; i++) {
        const ids: string[] = [];
        for (let k = 0; k < rows; k++) {
            const id = randomUUID(); ids.push(id);
            await healthy[i].school.run(() => outboxRepo.enqueue(id, {
                userId: null, schoolId: healthy[i].id, actorType: "system", action: "sweep.test.marker", entity: "SweepTest", entityId: `${healthy[i].id}:${k}`,
                module: "sweep-test", createdAt: new Date().toISOString(), newValue: { school: healthy[i].id, n: k },
            }));
        }
        outboxIds.push(ids);
    }

    const windowed = (high: string) => ({
        async findSweepPage(p: { after?: string; limit: number }) {
            const rows = await realRepo.findSweepPage({ after: p.after && p.after > LOW ? p.after : LOW, limit: p.limit });
            return rows.filter((r: any) => r.id <= high);
        },
    });

    let lateSchool: TestSchool | undefined;
    return {
        healthy, sid, late: { id: lateId, schemaName: lateSchemaName }, ids: { healthy: healthy.map(h => h.id), late: lateId, ineligible }, realRepo, windowed, prisma,
        createLateSchema: async () => (lateSchool = await createTestSchool({ schemaName: lateSchemaName })),
        outbox: (i) => ({ ids: outboxIds[i] }),
        async cleanup() {
            const everyId = [...healthy.map(h => h.id), lateId, ...ineligible];
            await prisma.auditLog.deleteMany({ where: { OR: [{ schoolId: { in: everyId } }, { entityId: { in: everyId } }] } }).catch(() => undefined);
            await prisma.school.deleteMany({ where: { id: { in: everyId } } }).catch(() => undefined);
            for (const h of healthy) await h.school.drop();
            if (lateSchool) await lateSchool.drop();
        },
    };
}

/** Makes the container hand out `repo` wherever the sweeps ask for the school repository. */
export async function useSchoolRepository(repo: any): Promise<void> {
    const { container } = await import("../../src/container");
    container.register({ schoolRepository: asValue(repo) });
}

/** A BullMQ-like job whose progress is stored, for runs that do not need a real queue. */
export const memoryJob = (id: string, opts: { attempts?: number } = {}) => {
    const j: any = { id, attemptsMade: 0, opts, progress: undefined, saved: [] as any[], async updateProgress(p: object) { j.saved.push(p); j.progress = p; } };
    return j as { id: string; attemptsMade: number; opts: { attempts?: number }; progress: any; saved: any[]; updateProgress(p: object): Promise<void> };
};
