import { AppError } from "../../../shared/errors/domain.errors";

const err = (message: string, status: number, code: string) => new AppError(message, status, true, code);
export const mfaErrors = {
    challengeInvalid: () => err("This sign-in step has expired. Sign in again.", 401, "MFA_CHALLENGE_INVALID"),
    codeInvalid:      () => err("That code is not correct.", 401, "MFA_CODE_INVALID"),
    locked:           () => err("Too many wrong codes. Try again in 15 minutes.", 429, "MFA_LOCKED"),
    grantInvalid:     () => err("That setup code is not valid or has expired.", 401, "MFA_GRANT_INVALID"),
    enrolmentExpired: () => err("Setup took too long. Ask for a new setup code.", 401, "MFA_ENROLMENT_EXPIRED"),
    unavailable:      () => err("Sign-in security is temporarily unavailable. Try again shortly.", 503, "MFA_UNAVAILABLE"),
    notEligible:      (message: string) => err(message, 409, "MFA_NOT_ELIGIBLE"),
};
