import { Request, Response, NextFunction, RequestHandler } from "express";
import { setAuthCookies } from "../../../infrastructure/middleware/auth.middleware";
import { sendSuccess } from "../../../shared/utils/api-response";
import { authErrors } from "../domain/auth.errors";
import { MfaSignInUseCase } from "./mfa-sign-in.usecase";
import { MfaService } from "./mfa.service";

const meta = (req: Request) => ({ ip: req.ip ?? req.socket.remoteAddress ?? "unknown", userAgent: req.get("user-agent") ?? null });
/** Administrator sign-in happens on the platform address only. */
const onPlatformHost = (req: Request) => { if (req.schoolId && req.schoolId !== "PUBLIC") throw authErrors.tenantMismatch(); };
const signedInAdmin = (req: Request) => {
    if (!req.auth || req.auth.schoolId !== null) throw authErrors.tenantMismatch();
    return req.auth.userId;
};

export class MfaController {
    constructor(private readonly d: { mfaSignInUseCase: MfaSignInUseCase; mfaService: MfaService }) {}

    private handle = (fn: (req: Request, res: Response) => Promise<unknown>, message: string): RequestHandler =>
        async (req: Request, res: Response, next: NextFunction) => {
            try {
                res.set("Cache-Control", "no-store"); // secrets, grants and recovery codes are shown once
                const data = await fn(req, res) as { tokens?: { accessToken: string; refreshToken: string } };
                if (data.tokens) setAuthCookies(res, data.tokens.accessToken, data.tokens.refreshToken);
                sendSuccess(res, data, message);
            } catch (e) { next(e); }
        };

    startEnrolment = this.handle(async req => { onPlatformHost(req); return this.d.mfaSignInUseCase.startEnrolment(req.body.challenge, req.body.grant); }, "Add this account to your authenticator app");
    confirmEnrolment = this.handle(async req => { onPlatformHost(req); return this.d.mfaSignInUseCase.confirmEnrolment(req.body.challenge, req.body.code, meta(req)); }, "MFA is set up");
    verify = this.handle(async req => { onPlatformHost(req); return this.d.mfaSignInUseCase.verify(req.body.challenge, req.body, meta(req)); }, "Signed in");
    regenerateRecoveryCodes = this.handle(async req => ({ recoveryCodes: await this.d.mfaService.regenerateRecoveryCodes(signedInAdmin(req), req.body.code) }), "New recovery codes");
    issueAdminGrant = this.handle(async req => ({ grant: await this.d.mfaService.issueAdminGrant(signedInAdmin(req), String(req.params.userId), req.body.code) }), "Setup code issued");
}
