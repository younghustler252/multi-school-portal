import { randomUUID } from "crypto";
import type { Prisma } from "../../../generated/public/client";
import { TokenService, AccessTokenPayload } from "../../../shared/services/token.service";
import { IRefreshTokenRepository } from "../repositories/refresh-token.repository";
import { TokenHashService } from "./token-hash.service";
import { AuthTokens } from "../types/auth.types";

/** What entitles this session to exist. Required, so that no caller can forget the second factor. */
export type SessionProof =
    | { kind: "school" }
    | { kind: "platform"; verifiedAt: Date; version: number }
    | { kind: "impersonation"; impersonatorVersion: number };

export interface IssueSessionParams {
    proof:              SessionProof;
    userId:             string;
    schoolId:           string | null;   // null = platform session
    membershipId:       string | null;   // tenant Membership.id or PlatformMember.id
    mustChangePassword: boolean;
    ip:                 string;
    userAgent:          string | null;
    familyId?:          string;          // keep the family when rotating
    tokenId?:           string;          // pre-generated id (rotation claims it first)
    impersonatorId?:    string | null;   // platform user id when impersonating
    expiresAt?:         Date;            // override (impersonation cap, inherited absolute expiry)
}

/*
|--------------------------------------------------------------------------
| AUTH SESSION SERVICE
| The single place that mints an access token + refresh token and persists the
| refresh row. The refresh row stores only the HMAC of the token, plus the
| school, membership and impersonator so a refresh can re-validate the exact
| session it came from.
|--------------------------------------------------------------------------
*/

export class AuthSessionService {
    private readonly tokens:  TokenService;
    private readonly refresh: IRefreshTokenRepository;
    private readonly hasher:  TokenHashService;

    constructor({ tokenService, refreshTokenRepository, tokenHashService }: {
        tokenService: TokenService;
        refreshTokenRepository: IRefreshTokenRepository;
        tokenHashService: TokenHashService;
    }) {
        this.tokens  = tokenService;
        this.refresh = refreshTokenRepository;
        this.hasher  = tokenHashService;
    }

    newTokenId(): string {
        return randomUUID();
    }

    /**
     * `opts.tx` (R4.1.2D): persist the refresh row inside the caller's public transaction. The tokens are still only RETURNED here, after the row is
     * written, and the caller must not release them before its own transaction commits. Omitted = unchanged behaviour for every existing caller.
     */
    async issue(p: IssueSessionParams, opts: { tx?: Prisma.TransactionClient } = {}): Promise<AuthTokens> {
        const expected = p.schoolId === null ? "platform" : p.impersonatorId ? "impersonation" : "school";
        if (p.proof?.kind !== expected || (p.schoolId === null && p.impersonatorId)) {
            throw new Error(`Refusing to issue a ${expected} session with a ${p.proof?.kind ?? "missing"} proof`);
        }
        const proof = p.proof;
        const tokenId = p.tokenId ?? this.newTokenId();

        const claims: AccessTokenPayload = {
            sub: p.userId,
            tid: p.schoolId,
            mid: p.membershipId,
            mcp: p.mustChangePassword,
            ...(p.impersonatorId ? { imp: p.impersonatorId } : {}),
            ...(proof.kind === "platform" ? { mfa: Math.floor(proof.verifiedAt.getTime() / 1000), mfv: proof.version } : {}),
            ...(proof.kind === "impersonation" ? { imv: proof.impersonatorVersion } : {}),
        };

        const pair = this.tokens.generateTokenPair(claims, tokenId);

        await this.refresh.create({
            id:             tokenId,
            userId:         p.userId,
            token:          this.hasher.hashToken(pair.refreshToken),
            familyId:       p.familyId ?? tokenId,
            schoolId:       p.schoolId,
            membershipId:   p.membershipId,
            impersonatorId: p.impersonatorId ?? null,
            mfaVerifiedAt:          proof.kind === "platform" ? proof.verifiedAt : null,
            mfaVersion:             proof.kind === "platform" ? proof.version : null,
            impersonatorMfaVersion: proof.kind === "impersonation" ? proof.impersonatorVersion : null,
            userAgent:      p.userAgent ? p.userAgent.slice(0, 255) : null,
            ipAddress:      p.ip,
            expiresAt:      p.expiresAt ?? this.tokens.getRefreshTokenExpiry(),
        }, opts.tx);

        return { accessToken: pair.accessToken, refreshToken: pair.refreshToken };
    }
}
