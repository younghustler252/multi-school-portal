/* Fixture for the R4.1.2A invite-recovery tests. Everything here is PRODUCTION code wired the way the container wires it:
   the real public Prisma client (PostgreSQL), the real repositories, the real PasswordService (bcrypt) and the real Redis-backed
   LoginAttemptService, so throttling is tested for real, not faked. Only ids and e-mail addresses are test-shaped (unique per run,
   removed afterwards). Import it AFTER any environment a test needs (for example PGOPTIONS), because the database client is created on import. */
import { randomBytes, randomUUID } from "node:crypto";
import bcrypt from "bcrypt";

export async function buildInviteWorld() {
    const pg   = await import("../../src/infrastructure/database/prisma/prisma.client");
    const { InviteRepositoryImpl }  = await import("../../src/modules/auth/repositories/invite.repository.impl");
    const { UserRepositoryImpl }    = await import("../../src/modules/auth/repositories/user.repository.impl");
    const { UserMapper }            = await import("../../src/modules/auth/mappers/user.mapper");
    const { PasswordService }       = await import("../../src/shared/services/password.service");
    const { TokenHashService }      = await import("../../src/modules/auth/services/token-hash.service");
    const { LoginAttemptService }   = await import("../../src/modules/auth/services/login-attempt.service");
    const { InviteClaimService }    = await import("../../src/modules/auth/services/invite-claim.service");
    const { InviteUserResolutionService } = await import("../../src/modules/auth/services/invite-user-resolution.service");
    const { redisConnection }       = await import("../../src/infrastructure/jobs/connection");

    const prisma = pg.prisma;
    const tag = randomBytes(4).toString("hex");
    const prefix = `r412a-${tag}-`;
    const inviteRepository = new InviteRepositoryImpl({ prismaClient: prisma });
    const userRepository   = new UserRepositoryImpl({ prismaClient: prisma, userMapper: new UserMapper() });
    const passwordService  = new PasswordService();
    const loginAttemptService = new LoginAttemptService({ tokenHashService: new TokenHashService() });
    const claims     = new InviteClaimService({ inviteRepository });
    const resolution = new InviteUserResolutionService({ prismaClient: prisma, userRepository, passwordService, loginAttemptService, inviteClaimService: claims });

    const attempted: Array<[string, string]> = [];
    let n = 0;
    const PW = "Correct-Horse-9!";
    const hash = (plain: string) => bcrypt.hash(plain, 4);            // cheap cost for fixtures; PasswordService.compare accepts any cost

    const sender = await prisma.user.create({ data: { email: `${prefix}sender@example.test`, passwordHash: await hash(PW), isEmailVerified: true } });

    const world = {
        prisma, tag, PW, sender, claims, resolution, invites: inviteRepository, users: userRepository, loginAttemptService, redis: redisConnection,
        email: (label: string) => `${prefix}${label}@example.test`,
        /** A distinct client address per call so throttling counters of different tests never mix. */
        ip: () => { const ip = `10.${(parseInt(tag.slice(0, 2), 16) % 200) + 20}.${Math.floor(++n / 250)}.${n % 250}`; return ip; },
        track(email: string, ip: string) { attempted.push([email, ip]); },
        hash,
        async makeUser(label: string, o: { password?: string; isActive?: boolean; isEmailVerified?: boolean } = {}) {
            const email = world.email(label);
            const row = await prisma.user.create({ data: { email, passwordHash: await hash(o.password ?? PW), isActive: o.isActive ?? true, isEmailVerified: o.isEmailVerified ?? false, firstName: "Existing", lastName: "Person" } });
            return { id: row.id, email, password: o.password ?? PW };
        },
        async makeInvite(label: string, o: { email?: string; persona?: "STAFF" | "STUDENT" | "GUARDIAN"; expiresAt?: Date; revokedAt?: Date | null } = {}) {
            const email = o.email ?? world.email(label);
            return prisma.invite.create({ data: {
                email, persona: o.persona ?? "STAFF", token: `tok-${tag}-${randomUUID()}`, schoolId: `school-${tag}`, sentById: sender.id,
                expiresAt: o.expiresAt ?? new Date(Date.now() + 86_400_000), revokedAt: o.revokedAt ?? null,
            } });
        },
        invite:  (id: string) => prisma.invite.findUniqueOrThrow({ where: { id } }),
        userRows: (email: string) => prisma.user.findMany({ where: { email } }),
        /** Moves a lease into the past using the DATABASE clock, the only clock the protocol trusts. */
        expireLease: (id: string) => prisma.$executeRaw`UPDATE "Invite" SET "claimExpiresAt" = timezone('UTC', now()) - interval '5 seconds' WHERE "id" = ${id}`,
        async cleanup() {
            try {
                await prisma.invite.deleteMany({ where: { email: { startsWith: prefix } } });
                await prisma.user.deleteMany({ where: { email: { startsWith: prefix } } });
                for (const [e, ip] of attempted) await loginAttemptService.clear(e, ip);
            } finally {
                await pg.disconnectPrisma();
                redisConnection.disconnect();
            }
        },
    };
    return world;
}
export type InviteWorld = Awaited<ReturnType<typeof buildInviteWorld>>;
