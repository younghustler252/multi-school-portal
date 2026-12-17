import { randomUUID } from "crypto";
import { Prisma, PrismaClient } from "../../../generated/public/client";
import { IUserRepository } from "../repositories/user.repository";
import { PasswordService } from "../../../shared/services/password.service";
import { AppError } from "../../../shared/errors/domain.errors";
import { LoginAttemptService } from "./login-attempt.service";
import { InviteClaimService, ClaimHandle } from "./invite-claim.service";
import { authErrors } from "../domain/auth.errors";
import { AuthCodes } from "../domain/auth.enums";
import { INVITE_P2_TX_MAX_WAIT_MS, INVITE_P2_TX_TIMEOUT_MS } from "../domain/invite-recovery.constants";

/** What the existing-account proof established, and what P2 must find unchanged when it binds the account to the invite. */
export interface AccountSnapshot {
    id:                string;
    email:             string;
    isActive:          boolean;
    passwordChangedAt: Date | null;
}

export interface NewAccountInput {
    /** Hashed in P0, before the claim and outside every transaction. */
    passwordHash: string;
    firstName:    string;
    lastName:     string;
    phone?:       string | null;
}

export interface ResolveUserInput {
    claim:       ClaimHandle;
    inviteEmail: string;
    /** As submitted. Used only to prove an existing account (unique-email conflict, resume); never stored. */
    password:    string;
    ip:          string;
    /** Set when P0 found no account for the email (new-user submission). */
    newAccount?: NewAccountInput;
    /** Set when P0 already proved an existing account (see `proveExistingAccount`). */
    existing?:   AccountSnapshot;
    /** Eligibility check run after proof and before binding, e.g. "already a member" (a tenant read the caller owns). Throw to refuse. */
    beforeBind?: (account: AccountSnapshot) => Promise<void>;
}

export interface ResolveUserResult {
    userId:  string;
    /** A User row was created by this call. */
    created: boolean;
    /** The user had already been decided by an earlier, committed P2; nothing was written. */
    resumed: boolean;
}

/** Test seams only: let a test fail the transaction at an exact point, or pause inside it. Production code never passes them. */
export interface ResolutionHooks {
    afterFence?:      () => Promise<void>;
    afterUserCreate?: () => Promise<void>;
    afterLock?:       () => Promise<void>;
}

const TX = { timeout: INVITE_P2_TX_TIMEOUT_MS, maxWait: INVITE_P2_TX_MAX_WAIT_MS } as const;

/**
 * True only for a unique-constraint violation on the named column (or constraint). Never matches an unrelated unique index
 * (for example a duplicate primary key). Reads both shapes Prisma reports: `meta.target` and the driver-adapter `cause.constraint`.
 */
export function isUniqueViolationOn(err: unknown, column: string, constraint?: string): boolean {
    const e = err as { code?: unknown; meta?: any } | null;
    if (!e || e.code !== "P2002") return false;
    const names: string[] = [];
    const collect = (v: unknown): void => {
        if (typeof v === "string") names.push(v);
        else if (Array.isArray(v)) v.forEach(collect);
    };
    collect(e.meta?.target);
    const c = e.meta?.driverAdapterError?.cause?.constraint;
    if (c) { collect(c.fields); collect(c.index); collect(c.name); }
    return names.some(n => n === column || (constraint !== undefined && n === constraint));
}

const sameInstant = (a: Date | null, b: Date | null): boolean => (a === null || b === null) ? a === b : a.getTime() === b.getTime();
const isCode = (e: unknown, code: string): boolean => e instanceof AppError && e.code === code;
const reasonOf = (e: unknown): string => (e instanceof AppError && e.code && /^[A-Z0-9_]{1,64}$/.test(e.code)) ? e.code : "P2_FAILED";

/*
|--------------------------------------------------------------------------
| INVITE USER RESOLUTION (P2)
| Decides WHICH user an invitation belongs to, atomically with recording that decision on the invite (R4.1.1 design, 6.3.1-6.3.3).
|
| One public-database transaction does, in this order:
|   1. FENCE   conditional UPDATE of the Invite (owner token, phase CLAIMED, no user yet, not revoked, live lease on the DB clock)
|              setting acceptedUserId + phase USER_READY. Zero rows => the claim is lost: abort before touching User.
|   2. USER    new account: create the User with a pre-generated id, UNVERIFIED (verification is set at completion, a later part)
|              existing account: lock the user row and re-check it is the same account as proven (same email, still active,
|              password unchanged since the proof). Email-verification state is never touched here.
| Any failure rolls the fence update back too: a User never exists without the invite recording it, and the invite never
| records a user that was not created or proven. Created users are never deleted.
|
| RESUME (a handle that already carries acceptedUserId) writes nothing, but it is FENCED too: it is refused unless the database
| confirms this handle is still the live owner of the USER_READY claim for that user (token, phase, user, not accepted/revoked,
| lease unexpired on the DB clock). Checked before the throttle/proof and again right after the slow proof. A stale, taken-over or
| expired handle gets ACCEPT_IN_PROGRESS and must not release anything. The result is a point-in-time check: P3/P4 must fence their
| own writes on the claim token and renew the lease at phase boundaries.
|
| NOT yet called by the accept endpoint.
|--------------------------------------------------------------------------
*/
export class InviteUserResolutionService {
    private readonly prisma:   PrismaClient;
    private readonly users:    IUserRepository;
    private readonly password: PasswordService;
    private readonly attempts: LoginAttemptService;
    private readonly claims:   InviteClaimService;

    constructor(d: {
        prismaClient: PrismaClient; userRepository: IUserRepository; passwordService: PasswordService;
        loginAttemptService: LoginAttemptService; inviteClaimService: InviteClaimService;
    }) {
        this.prisma = d.prismaClient; this.users = d.userRepository; this.password = d.passwordService;
        this.attempts = d.loginAttemptService; this.claims = d.inviteClaimService;
    }

    /**
     * The established existing-account proof, exactly as the legacy accept flow does it: throttle check, bcrypt compare,
     * failure recorded / cleared, deactivated account refused. Returns null when the password is wrong (the failure is
     * already recorded); throws when blocked or inactive. Shared by P0, the unique-email conflict path and resume.
     */
    async proveExistingAccount(email: string, password: string, ip: string): Promise<AccountSnapshot | null> {
        await this.attempts.assertNotBlocked(email, ip);
        const full = await this.users.findByEmailWithPassword(email);
        if (!full || !(await this.password.compare(password, full.passwordHash))) {
            await this.attempts.recordFailure(email, ip);
            return null;
        }
        await this.attempts.clear(email, ip);
        if (!full.isActive) throw authErrors.accountInactive();
        return { id: full.id, email: full.email, isActive: full.isActive, passwordChangedAt: full.passwordChangedAt ?? null };
    }

    /**
     * Runs P2 for a claim this caller owns. On any failure other than "claim lost" the claim is released (safe: a release can
     * only succeed while the invite is still CLAIMED with no user decided, so it can never undo a P2 that did commit).
     */
    async resolveUser(input: ResolveUserInput, options: { hooks?: ResolutionHooks } = {}): Promise<ResolveUserResult> {
        const { claim } = input;
        try {
            if (claim.acceptedUserId) return await this.resume(input);
            if (input.existing) {
                await input.beforeBind?.(input.existing);
                return await this.bindExisting(claim, input.existing, input.inviteEmail, options.hooks);
            }
            if (input.newAccount) return await this.createNew(input, options.hooks, 1);
            throw new Error("resolveUser needs either `existing` or `newAccount`");
        } catch (err) {
            if (!isCode(err, AuthCodes.ACCEPT_IN_PROGRESS)) await this.claims.releaseQuietly(claim, reasonOf(err));
            throw err;
        }
    }

    // ── fence: the single conditional write every P2 starts with ─────────────────────────────────────────────────────────────
    private async fence(tx: Prisma.TransactionClient, claim: ClaimHandle, userId: string): Promise<void> {
        const n = await tx.$executeRaw`
            UPDATE "Invite" SET "phase" = 'USER_READY'::"InvitePhase", "acceptedUserId" = ${userId}
            WHERE "id" = ${claim.inviteId}
              AND "claimToken" = ${claim.claimToken}
              AND "phase" = 'CLAIMED'::"InvitePhase"
              AND "acceptedUserId" IS NULL
              AND "accepted" = false
              AND "revokedAt" IS NULL
              AND "claimExpiresAt" > timezone('UTC', now())`;
        if (n !== 1) throw authErrors.acceptInProgress();   // aborts the transaction: nothing after this runs, nothing commits
    }

    // ── new account ──────────────────────────────────────────────────────────────────────────────────────────────────────
    private async createNew(input: ResolveUserInput, hooks: ResolutionHooks | undefined, attempt: number): Promise<ResolveUserResult> {
        const { claim, newAccount } = input;
        const userId = randomUUID();   // in memory only; durable only if the transaction below commits
        try {
            await this.prisma.$transaction(async tx => {
                await this.fence(tx, claim, userId);
                await hooks?.afterFence?.();
                await tx.user.create({ data: {
                    id: userId, email: input.inviteEmail, passwordHash: newAccount!.passwordHash,
                    firstName: newAccount!.firstName, lastName: newAccount!.lastName, phone: newAccount!.phone ?? null,
                    isActive: true, isEmailVerified: false, emailVerifiedAt: null,
                } });
                await hooks?.afterUserCreate?.();
            }, TX);
            return { userId, created: true, resumed: false };
        } catch (err) {
            if (!isUniqueViolationOn(err, "email", "User_email_key")) throw err;
            return this.afterEmailConflict(input, hooks, attempt);
        }
    }

    /**
     * Someone else committed a User with this email after P0 saw none. The whole P2 transaction (fence included) has rolled
     * back. The competing account is NEVER adopted on an email match: it must be proven with its own password under the normal
     * throttle, or the caller gets the documented safe conflict.
     */
    private async afterEmailConflict(input: ResolveUserInput, hooks: ResolutionHooks | undefined, attempt: number): Promise<ResolveUserResult> {
        const account = await this.users.findByEmail(input.inviteEmail);
        if (!account) {
            if (attempt < 2) return this.createNew(input, hooks, attempt + 1);   // the winner vanished (rolled back): one more try
            throw authErrors.acceptConflict();
        }
        const snapshot = await this.proveExistingAccount(input.inviteEmail, input.password, input.ip);
        if (!snapshot) throw authErrors.accountExistsSignInRequired();
        await input.beforeBind?.(snapshot);
        return this.bindExisting(input.claim, snapshot, input.inviteEmail, hooks);
    }

    // ── existing account ─────────────────────────────────────────────────────────────────────────────────────────────────────
    private async bindExisting(claim: ClaimHandle, snap: AccountSnapshot, inviteEmail: string, hooks: ResolutionHooks | undefined): Promise<ResolveUserResult> {
        await this.prisma.$transaction(async tx => {
            await this.fence(tx, claim, snap.id);
            await hooks?.afterFence?.();
            // Row lock: a password reset or deactivation that starts now waits for this transaction instead of slipping in between the check and the commit
            const rows = await tx.$queryRaw<{ id: string; email: string; isActive: boolean; passwordChangedAt: Date | null }[]>`
                SELECT "id", "email", "isActive", "passwordChangedAt" FROM "User" WHERE "id" = ${snap.id} FOR UPDATE`;
            await hooks?.afterLock?.();
            const u = rows[0];
            if (!u || u.email !== inviteEmail || !u.isActive || !sameInstant(u.passwordChangedAt, snap.passwordChangedAt)) throw authErrors.acceptAccountChanged();
        }, TX);
        return { userId: snap.id, created: false, resumed: false };
    }

    // ── a P2 that already committed: resume, never recreate ──────────────────────────────────────────────────────────────────
    private async resume(input: ResolveUserInput): Promise<ResolveUserResult> {
        const decided = input.claim.acceptedUserId!;
        // FENCE 1, before anything else: only the current owner of a live USER_READY claim may resume. A stale or expired handle is refused
        // here without touching the login throttle or the user, so it can neither proceed nor burn the real owner's attempts.
        await this.assertOwnsUserReady(input.claim);
        const user = await this.users.findById(decided);
        // Fail closed: the recorded user is gone or no longer matches this invitation. Never create a replacement.
        if (!user || user.email !== input.inviteEmail) throw authErrors.acceptStateInconsistent();
        const snapshot = await this.proveExistingAccount(input.inviteEmail, input.password, input.ip);
        if (!snapshot) throw authErrors.invalidCredentials();
        if (snapshot.id !== decided) throw authErrors.acceptStateInconsistent();
        // FENCE 2, immediately before returning: the bcrypt proof above is slow, so the lease may have run out or the claim been taken over meanwhile.
        await this.assertOwnsUserReady(input.claim);
        return { userId: decided, created: false, resumed: true };
    }

    /** Throws the lost-claim error (ACCEPT_IN_PROGRESS) unless the handle is the live owner. Callers must NOT release on it: the claim is not theirs. */
    private async assertOwnsUserReady(claim: ClaimHandle): Promise<void> {
        if (!(await this.claims.ownsUserReady(claim))) throw authErrors.acceptInProgress();
    }
}
