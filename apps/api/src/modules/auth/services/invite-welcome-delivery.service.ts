import { PrismaClient } from "../../../generated/public/client";
import { UrlService } from "../../../shared/services/url.service";
import { AuthMessageService } from "./auth-message.service";
import { safeFailureText } from "./invite-welcome-safe-text";
import { AuthWelcomeJob, isSafeWelcomeId, welcomeLogicalKey } from "../domain/invite-welcome.constants";

export type WelcomeSkipReason =
    | "invalid_payload" | "invite_missing" | "invite_not_completed" | "invite_revoked" | "user_mismatch" | "school_mismatch"
    | "user_missing" | "user_inactive" | "recipient_mismatch" | "membership_link_missing" | "school_missing" | "school_unavailable";

export type WelcomeDeliveryOutcome = { status: "sent" } | { status: "skipped"; reason: WelcomeSkipReason };

/** The error a failed delivery raises: its message is already sanitised and bounded, so it can be stored by the queue and logged as it is. */
export class WelcomeDeliveryError extends Error {
    constructor(message: string) { super(message); this.name = "WelcomeDeliveryError"; }
}

const normaliseEmail = (e: string): string => e.trim().toLowerCase();

/*
|--------------------------------------------------------------------------
| WELCOME-EMAIL DELIVERY (P6, worker side), R4.1.1 design sections 6.3 P6 and 9; task R4.1.2E
|
| Runs in the worker for one `welcome:<inviteId>` job. The job names three identifiers; EVERYTHING else is read now, from the public database:
|   invite  : COMPLETED, accepted, not revoked, accepted by the job's user, for the job's school (the state P4 leaves behind)
|   user    : exists, active, and still carries the invite's e-mail address (the recipient is the PERSISTED address of the accepted user, never a job field)
|   school  : exists and is not deleted; supplies the name and, through UrlService, the verified-custom-domain-aware sign-in URL
|   link    : the UserSchool row P4 wrote still exists
| Any mismatch is a SAFE SKIP: a sanitised diagnostic (reason code and invite id) and no mail. It never guesses a recipient and never repairs state.
|
| The mail is the existing platform-managed `auth.welcome` template through AuthMessageService.sendEmail: no new template, provider or URL logic. The
| variables are the persisted first name (the template greets "there" when there is none), the school name and the school URL. Nothing here issues, reads
| or logs a session, a token, a claim token or a password, and no tenant context is needed or opened.
|
| FAILURE: a provider or rendering error is logged (sanitised, bounded) and re-thrown as a WelcomeDeliveryError so the job FAILS and the failure stays
| visible in the queue. The queue makes ONE attempt (WELCOME_JOB_OPTIONS) and the worker never lets BullMQ re-run a stalled job, so a failed or interrupted
| delivery is not repeated: at most once, best effort. The accept request never waits for, sees or retries any of this.
|--------------------------------------------------------------------------
*/
export class InviteWelcomeDeliveryService {
    private readonly prisma:   PrismaClient;
    private readonly messages: AuthMessageService;
    private readonly urls:     UrlService;

    constructor({ prismaClient, authMessageService, urlService }: { prismaClient: PrismaClient; authMessageService: AuthMessageService; urlService: UrlService }) {
        this.prisma   = prismaClient;
        this.messages = authMessageService;
        this.urls     = urlService;
    }

    async deliver(data: unknown): Promise<WelcomeDeliveryOutcome> {
        const job = this.parse(data);
        if (!job) return this.skip(undefined, "invalid_payload");

        const invite = await this.prisma.invite.findUnique({
            where:  { id: job.inviteId },
            select: { id: true, email: true, schoolId: true, phase: true, accepted: true, revokedAt: true, acceptedUserId: true },
        });
        if (!invite)                                      return this.skip(job, "invite_missing");
        if (invite.revokedAt)                             return this.skip(job, "invite_revoked");
        if (invite.phase !== "COMPLETED" || !invite.accepted) return this.skip(job, "invite_not_completed");
        if (invite.acceptedUserId !== job.userId)         return this.skip(job, "user_mismatch");
        if (invite.schoolId !== job.schoolId)             return this.skip(job, "school_mismatch");

        const user = await this.prisma.user.findUnique({ where: { id: job.userId }, select: { id: true, email: true, firstName: true, isActive: true } });
        if (!user)                                        return this.skip(job, "user_missing");
        if (!user.isActive)                               return this.skip(job, "user_inactive");
        if (normaliseEmail(user.email) !== normaliseEmail(invite.email)) return this.skip(job, "recipient_mismatch");

        const school = await this.prisma.school.findUnique({
            where:  { id: job.schoolId },
            select: { id: true, name: true, subdomain: true, customDomain: true, customDomainVerifiedAt: true, deletedAt: true },
        });
        if (!school)                                      return this.skip(job, "school_missing");
        if (school.deletedAt)                             return this.skip(job, "school_unavailable");

        const link = await this.prisma.userSchool.findUnique({ where: { userId_schoolId: { userId: user.id, schoolId: job.schoolId } }, select: { userId: true } });
        if (!link)                                        return this.skip(job, "membership_link_missing");

        try {
            await this.messages.sendEmail("auth.welcome", user.email, {
                "recipient.firstName": user.firstName ?? undefined,
                "school.name":         school.name,
                "school.url":          this.urls.schoolUrl(school),
            });
        } catch (err) {
            const text = safeFailureText(err);
            console.error(`[auth-welcome] delivery failed (invite ${job.inviteId}): ${text}`);
            throw new WelcomeDeliveryError(text);
        }
        return { status: "sent" };
    }

    private parse(data: unknown): AuthWelcomeJob | null {
        if (typeof data !== "object" || data === null) return null;
        const { inviteId, userId, schoolId } = data as Record<string, unknown>;
        if (!isSafeWelcomeId(inviteId) || !isSafeWelcomeId(userId) || !isSafeWelcomeId(schoolId)) return null;
        welcomeLogicalKey(inviteId);
        return { inviteId, userId, schoolId };
    }

    private skip(job: AuthWelcomeJob | undefined, reason: WelcomeSkipReason): WelcomeDeliveryOutcome {
        console.warn(`[auth-welcome] skipped (invite ${job?.inviteId ?? "unknown"}): ${reason}`);
        return { status: "skipped", reason };
    }
}
