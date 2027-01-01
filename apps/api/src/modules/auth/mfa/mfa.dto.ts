import { z } from "zod";

const challenge = z.string().min(20).max(100);
const code = z.string().trim().regex(/^\d{6}$/, "Enter the 6-digit code");
export const MfaEnrolStartDto   = z.object({ challenge, grant: z.string().trim().min(10).max(60) });
export const MfaEnrolConfirmDto = z.object({ challenge, code });
export const MfaVerifyDto = z.object({ challenge, code: code.optional(), recoveryCode: z.string().trim().min(10).max(60).optional() })
    .refine(v => !!v.code !== !!v.recoveryCode, { message: "Enter a code or a recovery code", path: ["code"] });
export const MfaCodeDto = z.object({ code });
