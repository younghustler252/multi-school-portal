import { PrismaClient } from "../../../generated/public/client";
import { AuthMessageService } from "./auth-message.service";
import { UrlService } from "../../../shared/services/url.service";
import { welcomeDedupeKey } from "../domain/invite-welcome.keys";
import { sanitizeForLog } from "./welcome-log";

export type WelcomeSkipReason =
    | "malformed_job" | "invite_missing" | "invite_not_completed" | "invite_revoked" | "no_accepted_user"
    | "user_missing" | "user_inactive" | "user_unverified" | "email_mismatch" | "school_missing" | "school_deleted";

export type WelcomeDeliveryOutcome = { outcome: "sent" } | { outcome: "skipped"; reason: WelcomeSkipReason };

/** A provider/template failure, carrying only a sanitised, bounded message (it becomes the stored `failedReason` of the job). */
export class WelcomeDeliveryError extends Error {
    constructor(detail: string) { super(`welcome email delivery failed: ${detail}`); this.name = "WelcomeDeliveryError"; }
}

const normaliseEmail = (e: string): string => e.trim().toLowerCase();

/*
|--------------------------------------------------------------------------
| WELCOME DELIVERY (P6 worker side, R4.1.2E)
| Runs in the worker for ONE job. The job names only the invite; everything else is re-read from the PUBLIC database now, and the email is sent only if the
| persisted facts still describe a finished, un-revoked acceptance:
|   Invite: exists, phase COMPLETED, accepted, not revoked, has acceptedUserId
|   User:   exists (the accepted user), active, email verified, and its email still equals the invite's email
|   School: exists and not soft-deleted
| The recipient is ALWAYS the persisted `user.email` of the accepted user (never a payload value); the first name comes from the persisted user; the
| school name and sign-in URL come from the persisted school through UrlService (custom domain only when verified). Anything else is a safe SKIP with a
| sanitised diagnostic and no email: the recipient is never guessed.
| It reuses AuthMessageService.sendEmail("auth.welcome") and the platform-managed template; no tenant context, no session, no credential is involved.
| A provider/template failure is thrown as a WelcomeDeliveryError (sanitised) so the job is recorded as failed and kept; nothing here retries it.
|--------------------------------------------------------------------------
*/
export class InviteWelcomeDeliveryService {
    private readonly prisma:  PrismaClient;
    private readonly message: AuthMessageService;
    private readonly urls:    UrlService;

    constructor({ prismaClient, authMessageService, urlService }: { prismaClient: PrismaClient; authMessageService: AuthMessageService; urlService: UrlService }) {
        this.prisma  = prismaClient;
        this.message = authMessageService;
        this.urls    = urlService;
    }

    async deliver(job: { inviteId?: unknown; dedupeKey?: unknown }): Promise<WelcomeDeliveryOutcome> {
        // The payload came out of Redis: verify it is what we wrote (a string id whose logical key matches) before using it for anything.
        let inviteId: string;
        try {
            if (typeof job?.inviteId !== "string" || job.dedupeKey !== welcomeDedupeKey(job.inviteId)) return this.skip("unknown", "malformed_job");
            inviteId = job.inviteId;
        } catch { return this.skip("unknown", "malformed_job"); }

        const invite = await this.prisma.invite.findUnique({
            where: { id: inviteId }, select: { id: true, schoolId: true, email: true, phase: true, accepted: true, revokedAt: true, acceptedUserId: true },
        });
        if (!invite)                                      return this.skip(inviteId, "invite_missing");
        if (invite.revokedAt)                             return this.skip(inviteId, "invite_revoked");
        if (invite.phase !== "COMPLETED" || !invite.accepted) return this.skip(inviteId, "invite_not_completed");
        if (!invite.acceptedUserId)                       return this.skip(inviteId, "no_accepted_user");

        const user = await this.prisma.user.findUnique({
            where: { id: invite.acceptedUserId }, select: { email: true, firstName: true, isActive: true, isEmailVerified: true },
        });
        if (!user)                                        return this.skip(inviteId, "user_missing");
        if (!user.isActive)                               return this.skip(inviteId, "user_inactive");
        if (!user.isEmailVerified)                        return this.skip(inviteId, "user_unverified");
        if (normaliseEmail(user.email) !== normaliseEmail(invite.email)) return this.skip(inviteId, "email_mismatch");

        const school = await this.prisma.school.findUnique({
            where: { id: invite.schoolId }, select: { name: true, subdomain: true, customDomain: true, customDomainVerifiedAt: true, deletedAt: true },
        });
        if (!school)                                      return this.skip(inviteId, "school_missing");
        if (school.deletedAt)                             return this.skip(inviteId, "school_deleted");

        try {
            await this.message.sendEmail("auth.welcome", user.email, {
                "recipient.firstName": user.firstName ?? undefined,          // absent: the template's own default ("there")
                "school.name":         school.name,
                "school.url":          this.urls.schoolUrl(school),
            });
        } catch (err) {
            throw new WelcomeDeliveryError(sanitizeForLog(err));
        }
        return { outcome: "sent" };
    }

    private skip(inviteId: string, reason: WelcomeSkipReason): WelcomeDeliveryOutcome {
        console.warn(`[welcome] skipped invite ${inviteId}: ${reason}`);
        return { outcome: "skipped", reason };
    }
}
