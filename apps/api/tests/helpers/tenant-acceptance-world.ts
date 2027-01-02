/* Fixture for the R4.1.2B (P3) tests: the R4.1.2A invite world (real public PostgreSQL, real repositories) plus a REAL throwaway school schema
   (every tenant table, built by createTestSchool) and PRODUCTION P3 wiring: real tenant AuditOutbox repository, real AuditService, real
   InviteTenantAcceptanceService. Only the public AuditLog sink is a recording map (the relay test needs a School row otherwise). */
import { randomUUID } from "node:crypto";
import { buildInviteWorld } from "./invite-world";
import { createTestSchool, mainBranchId, TestSchool } from "./test-database";

export async function buildTenantAcceptanceWorld() {
    const base = await buildInviteWorld();
    const school: TestSchool = await createTestSchool();
    const pg   = await import("../../src/infrastructure/database/prisma/prisma.client");
    const { AuditService }  = await import("../../src/modules/audit/services/audit.service");
    const { AuditOutboxRepositoryImpl } = await import("../../src/modules/audit/repositories/audit-outbox.repository.impl");
    const { InviteTenantAcceptanceService } = await import("../../src/modules/auth/services/invite-tenant-acceptance.service");

    const publicAudit = new Map<string, any>();
    const auditRepository: any = {
        async create(row: any) { publicAudit.set(row.id, row); return row; },
        async createManyIdempotent(rows: any[]) { let n = 0; for (const r of rows) if (!publicAudit.has(r.id)) { publicAudit.set(r.id, r); n++; } return n; },
    };
    const outboxRepo = new AuditOutboxRepositoryImpl();
    const audit = new AuditService({ auditRepository, auditOutboxRepository: outboxRepo });
    const p3 = new InviteTenantAcceptanceService({ prismaClient: base.prisma, inviteRepository: base.invites, auditService: audit });

    const tdb = () => pg.getTenantClient();
    const run = <T>(fn: () => Promise<T>) => school.run(fn);

    // Roles (what P0 would have resolved) and the main branch
    const seed = await run(async () => {
        const branch = await mainBranchId(tdb());
        const mk = (name: string, persona: "STAFF" | "GUARDIAN" | "STUDENT", key: string) =>
            tdb().schoolRole.create({ data: { name, persona, kind: "SYSTEM_LOCKED", sourceTemplateKey: key } });
        return { branch, staffRole: await mk("Teacher", "STAFF", "teacher"), adminRole: await mk("School Admin", "STAFF", "school_admin"),
                 guardianRole: await mk("Guardian", "GUARDIAN", "guardian"), studentRole: await mk("Student", "STUDENT", "student") };
    });

    const ctx = {
        ...base, school, seed, p3, audit, publicAudit, outboxRepo, tdb, run,
        /** A persona record the school already has. */
        async makeStaff(o: { isActive?: boolean; deletedAt?: Date | null; userId?: string | null } = {}) {
            return run(() => tdb().staff.create({ data: { firstName: "Sam", lastName: "Staff", isActive: o.isActive ?? true, deletedAt: o.deletedAt ?? null, userId: o.userId ?? null, category: "teaching" } }));
        },
        async makeGuardian(o: { isActive?: boolean; userId?: string | null } = {}) {
            return run(() => tdb().guardian.create({ data: { firstName: "Gia", lastName: "Guardian", email: `g-${randomUUID()}@example.test`, isActive: o.isActive ?? true, userId: o.userId ?? null } }));
        },
        async makeStudent(o: { isActive?: boolean; userId?: string | null } = {}) {
            return run(() => tdb().student.create({ data: { firstName: "Stu", lastName: "Student", branchId: seed.branch, isActive: o.isActive ?? true, userId: o.userId ?? null } }));
        },
        /**
         * A real durable claim moved to USER_READY the way a committed P2 leaves it (P2 itself is covered by its own suite): the invite is claimed through
         * the production P1, then the decided user is recorded.
         */
        async readyClaim(inviteId: string, userId: string) {
            const claim = await base.claims.claim(inviteId);
            if (!claim) throw new Error("fixture: invite not claimable");
            await base.prisma.invite.update({ where: { id: inviteId }, data: { phase: "USER_READY", acceptedUserId: userId } });
            return Object.assign(Object.create(Object.getPrototypeOf(claim)), claim, { phase: "USER_READY" as const, acceptedUserId: userId });
        },
        /** A takeover after the lease ran out: the production P1 again, which keeps USER_READY and the user. */
        async takeover(inviteId: string) {
            await base.expireLease(inviteId);
            const claim = await base.claims.claim(inviteId);
            if (!claim) throw new Error("fixture: takeover refused");
            return claim;
        },
        input(claim: any, invite: { id: string; schoolId: string; persona: any; personaEntityId: string | null; sentById: string }, role: { id: string; sourceTemplateKey: string | null }, extra: object = {}) {
            return { claim, invite: { id: invite.id, schoolId: invite.schoolId, persona: invite.persona, personaEntityId: invite.personaEntityId, sentById: invite.sentById }, role: { id: role.id, sourceTemplateKey: role.sourceTemplateKey }, ...extra };
        },
        /** One number per tenant table P3 can touch, to prove "nothing changed" after a failure. */
        snapshot: () => run(async () => {
            const db = tdb();
            const [staff, staffBranch, membership, membershipRole, outbox, seq, linkedStaff] = await Promise.all([
                db.staff.count(), db.staffBranch.count(), db.membership.count(), db.membershipRole.count(), db.auditOutbox.count(),
                db.numberSequence.findMany({ orderBy: { key: "asc" } }), db.staff.count({ where: { userId: { not: null } } }),
            ]);
            const guardians = await db.guardian.count({ where: { userId: { not: null } } });
            const students  = await db.student.count({ where: { userId: { not: null } } });
            return JSON.stringify({ staff, staffBranch, membership, membershipRole, outbox, seq: seq.map(s => [s.key, s.nextValue]), linkedStaff, guardians, students });
        }),
        async cleanup() {
            try { await run(async () => { const db = tdb(); await db.membershipRole.deleteMany(); await db.membership.deleteMany(); }); } catch { /* schema is dropped next */ }
            await base.cleanup();
            await school.drop();
        },
    };
    return ctx;
}
export type TenantAcceptanceWorld = Awaited<ReturnType<typeof buildTenantAcceptanceWorld>>;
