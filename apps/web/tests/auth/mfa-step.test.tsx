// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/dom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("qrcode", () => ({ default: { toDataURL: async () => "data:image/png;base64,AAAA" } }));
vi.mock("@/features/auth/services/auth.api", () => ({ authApi: { mfaEnrolStart: vi.fn(), mfaEnrolConfirm: vi.fn(), mfaVerify: vi.fn() } }));

import { MfaStep } from "@/features/auth/components/mfa-step";
import { authApi } from "@/features/auth/services/auth.api";
import { isSessionlessAuthUrl } from "@/lib/api/refresh-rules";

let root: Root | null = null;
function render(ui: ReactElement) {
	const host = document.body.appendChild(document.createElement("div"));
	act(() => { root = createRoot(host); root.render(ui); });
}
beforeEach(() => { vi.clearAllMocks(); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); });
afterEach(() => { act(() => root?.unmount()); root = null; document.body.innerHTML = ""; });

const signedIn = vi.fn();
const ok = <T,>(data: T) => ({ success: true as const, message: "ok", data });
const authenticated = ok({ status: "AUTHENTICATED", user: { mustChangePassword: false } }) as never;
const type = (label: RegExp | string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const go = () => fireEvent.click(screen.getByRole("button", { name: "Continue" }));

describe("two-step sign-in", () => {
	it("verifies an authenticator code, and offers a recovery code instead", async () => {
		vi.mocked(authApi.mfaVerify).mockResolvedValueOnce({ success: false, code: "MFA_CODE_INVALID", message: "That code is not correct." }).mockResolvedValue(authenticated);
		render(<MfaStep challenge="ch" enrol={false} onSignedIn={signedIn} onCancel={() => undefined} />);
		type(/6-digit code/, "000000");
		go();
		await screen.findByText("That code is not correct.");
		expect(signedIn).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole("button", { name: /Use a recovery code/ }));
		await screen.findByLabelText("Recovery code");
		type("Recovery code", "ABCDE-12345-ABCDE-12345");
		go();
		await waitFor(() => expect(signedIn).toHaveBeenCalledWith(false));
		expect(authApi.mfaVerify).toHaveBeenLastCalledWith({ challenge: "ch", recoveryCode: "ABCDE-12345-ABCDE-12345" });
	});

	it("enrols with a setup code, shows the QR and key, then the recovery codes before entering", async () => {
		vi.mocked(authApi.mfaEnrolStart).mockResolvedValue(ok({ secret: "SECRETKEY", otpauthUri: "otpauth://totp/x" }) as never);
		vi.mocked(authApi.mfaEnrolConfirm).mockResolvedValue(ok({ status: "AUTHENTICATED", user: { mustChangePassword: true }, recoveryCodes: ["CODE-ONE", "CODE-TWO"] }) as never);
		render(<MfaStep challenge="ch" enrol onSignedIn={signedIn} onCancel={() => undefined} />);
		type("Setup code", " grant-code ");
		go();
		await screen.findByText("SECRETKEY");
		await screen.findByRole("img", { name: /QR code/ });
		expect(authApi.mfaEnrolStart).toHaveBeenCalledWith({ challenge: "ch", grant: "grant-code" });
		type(/6-digit code/, "123456");
		go();
		await screen.findByText("CODE-TWO");
		expect(signedIn).not.toHaveBeenCalled();
		expect(screen.queryByText("SECRETKEY")).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: /I have saved them/ }));
		expect(signedIn).toHaveBeenCalledWith(true);
		expect(localStorage.length + sessionStorage.length).toBe(0);
	});

	it("only the sign-in calls are sessionless; recovery codes and grants need the session", () => {
		for (const path of ["/auth/mfa/verify", "/auth/mfa/enrol/start", "/auth/mfa/enrol/confirm"]) expect(isSessionlessAuthUrl(path)).toBe(true);
		for (const path of ["/auth/mfa/recovery-codes", "/auth/mfa/admins/u1/grant"]) expect(isSessionlessAuthUrl(path)).toBe(false);
	});
});
