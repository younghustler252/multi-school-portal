/*
| The second half of a platform sign-in. A session is created only in the same transaction that uses up the code.
*/
import type { PrismaClient, Prisma } from "../../../generated/public/client";
import { IUserRepository } from "../repositories/user.repository";
import { UserMapper } from "../mappers/user.mapper";
import { AuthSessionService } from "../services/auth-session.service";
import { MembershipService } from "../services/membership.service";
import { authErrors } from "../domain/auth.errors";
import { AuthenticatedResult, RequestMeta } from "../types/auth.types";
import { MfaService, Factor } from "./mfa.service";
import { MfaChallengeStore } from "./mfa-challenge.store";
import { otpauthUri } from "./totp";

interface Dependencies {
    prismaClient: PrismaClient; userRepository: IUserRepository; userMapper: UserMapper; authSessionService: AuthSessionService;
    membershipService: MembershipService; mfaService: MfaService; mfaChallengeStore: MfaChallengeStore;
}

export class MfaSignInUseCase {
    constructor(private readonly d: Dependencies) {}

    /** The password was checked at most five minutes ago; the account and the administrator role are checked again. */
    private async admin(userId: string) {
        const user = await this.d.userRepository.findById(userId);
        const member = user?.isActive ? await this.d.membershipService.getActivePlatformMember(userId) : null;
        if (!user || !member) throw authErrors.invalidCredentials();
        return { user, member };
    }

    async startEnrolment(challenge: string, grant: string): Promise<{ secret: string; otpauthUri: string }> {
        const userId = await this.d.mfaChallengeStore.attempt(challenge, "enrol");
        const { user } = await this.admin(userId);
        const secret = await this.d.mfaService.startEnrolment(userId, grant);
        return { secret, otpauthUri: otpauthUri(secret, user.email, "SchoolPortal Admin") };
    }

    async confirmEnrolment(challenge: string, code: string, meta: RequestMeta): Promise<AuthenticatedResult & { recoveryCodes: string[] }> {
        const userId = await this.d.mfaChallengeStore.attempt(challenge, "enrol");
        const identity = await this.admin(userId);
        const proof = await this.d.mfaService.checkEnrolment(userId, code);
        await this.d.mfaChallengeStore.consume(challenge);
        let recoveryCodes: string[] = [];
        const result = await this.session(identity, meta, async tx => {
            const activated = await proof.activate(tx);
            recoveryCodes = activated.recoveryCodes;
            return activated.version;
        });
        return { ...result, recoveryCodes };
    }

    async verify(challenge: string, factor: Factor, meta: RequestMeta): Promise<AuthenticatedResult> {
        const userId = await this.d.mfaChallengeStore.attempt(challenge, "verify");
        const identity = await this.admin(userId);
        const proof = await this.d.mfaService.check(userId, factor);
        await this.d.mfaChallengeStore.consume(challenge);
        return this.session(identity, meta, async tx => {
            await proof.spend(tx);
            return proof.version;
        });
    }

    private async session(
        { user, member }: Awaited<ReturnType<MfaSignInUseCase["admin"]>>, meta: RequestMeta,
        useFactor: (tx: Prisma.TransactionClient) => Promise<number>,
    ): Promise<AuthenticatedResult> {
        const tokens = await this.d.prismaClient.$transaction(async tx => {
            const version = await useFactor(tx);
            const issued = await this.d.authSessionService.issue({
                proof: { kind: "platform", verifiedAt: new Date(), version },
                userId: user.id, schoolId: null, membershipId: member.id,
                mustChangePassword: user.mustChangePassword, ip: meta.ip, userAgent: meta.userAgent,
            }, { tx });
            await this.d.mfaService.audit(tx, "auth.login", user.id, { kind: "platform", mfa: true });
            return issued;
        });
        await this.d.userRepository.updateLastLogin(user.id, meta.ip, null);
        return {
            status: "AUTHENTICATED", user: this.d.userMapper.toResponse(user),
            session: { kind: "platform", schoolId: null, membershipId: member.id, persona: null }, tokens,
        };
    }
}
