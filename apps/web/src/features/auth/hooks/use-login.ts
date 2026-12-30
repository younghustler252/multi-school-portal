"use client";

import { useCallback, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { authApi } from "@/features/auth/services/auth.api";
import { API_CODES, isApiError } from "@/lib/api/api-error";
import { resolveDestination, safeReturnTo } from "@/lib/auth/destination";
import { isSafeSchoolUrl } from "@/lib/auth/safe-url";
import type { Persona, SessionStatus } from "@/lib/auth/session-types";
import { useAuthStore } from "@/stores/auth.store";
import { ROUTES } from "@/lib/routes";

/*
| The login flow shared by /login, /portal-login and /admin-login (AUTH-004).
| It owns every outcome of POST /auth/login so the three pages only draw forms:
|   ready                → leave for `returnTo` or the session's home
|   redirect              → exactly one school: send the browser to its address (nothing is authenticated yet)
|   selecting            → the page shows <LoginSelection>; a persona choice re-submits the SAME credentials with `persona`
|   must-change-password → /change-password
|   EMAIL_NOT_VERIFIED   → send a code and go to /verify-email
| The password is kept only in this hook's ref for the persona step; it is never stored.
*/

interface Options {
	/** Called after a successful, ready login, before navigation. Return an error message to refuse the session. */
	accept?: (ctx: { kind: "school" | "platform" }) => string | null;
	onReady?: () => void;
}

export function useLogin(options: Options = {}) {
	const router = useRouter();
	const login = useAuthStore((s) => s.login);
	const logout = useAuthStore((s) => s.logout);
	const cancelSelection = useAuthStore((s) => s.cancelSelection);
	const status = useAuthStore((s) => s.status);
	const selection = useAuthStore((s) => s.selection);
	const [error, setError] = useState<string | null>(null);
	const [pending, setPending] = useState(false);
	/** Set while an administrator still has to pass the second factor. */
	const [mfa, setMfa] = useState<{ challenge: string; enrol: boolean } | null>(null);
	const finishMfaSignIn = useAuthStore((s) => s.finishMfaSignIn);
	const credentials = useRef<{ email: string; password: string } | null>(null);

	/** Where a person goes once the API has given them a session. */
	const arrive = useCallback(
		async (outcome: "ready" | "must-change-password") => {
			if (outcome === "must-change-password") {
				router.replace(ROUTES.auth.changePassword);
				return;
			}
			const { profile, permissions } = useAuthStore.getState();
			if (!profile || !permissions) return;
			const refusal = options.accept?.({ kind: profile.session.kind }) ?? null;
			if (refusal) {
				await logout();
				setError(refusal);
				return;
			}
			options.onReady?.();
			const query = new URLSearchParams(window.location.search);
			// `returnTo` is ours; `redirect` is what proxy.ts sets when it bounces an unauthenticated request.
			const returnTo = safeReturnTo(query.get("returnTo") ?? query.get("redirect"));
			router.replace(returnTo ?? resolveDestination(profile, permissions));
		},
		[logout, options, router],
	);

	const completeMfa = useCallback(
		async (mustChangePassword: boolean) => {
			const outcome = await finishMfaSignIn(mustChangePassword);
			setMfa(null);
			if (outcome.status === "sign-in") {
				setError("You are verified, but your session could not be loaded. Sign in again.");
				return;
			}
			await arrive(outcome.status);
		},
		[arrive, finishMfaSignIn],
	);

	const submit = useCallback(
		async (email: string, password: string, persona?: Persona) => {
			setError(null);
			setPending(true);
			credentials.current = { email, password };
			try {
				const outcome = await login(email, password, persona);
				if (outcome.status === "selecting") return;
				credentials.current = null;
				if (outcome.status === "redirect") {
					if (!isSafeSchoolUrl(outcome.url)) {
						setError("This school's address is not valid. Please contact support.");
						return;
					}
					// The person signs in again there: no token or cookie is shared across addresses.
					window.location.assign(outcome.url);
					return;
				}
				if (outcome.status === "mfa") {
					setMfa({ challenge: outcome.challenge, enrol: outcome.enrol });
					return;
				}
				await arrive(outcome.status);
			} catch (err) {
				credentials.current = null;
				if (isApiError(err) && err.code === API_CODES.EMAIL_NOT_VERIFIED) {
					void authApi.resendOtp({ email });
					router.push(`${ROUTES.auth.verifyEmail}?email=${encodeURIComponent(email)}`);
					return;
				}
				setError(isApiError(err) ? err.message : "Login failed. Please try again.");
			} finally {
				setPending(false);
			}
		},
		[arrive, login, router],
	);

	const choosePersona = useCallback(
		(persona: Persona) => {
			const c = credentials.current;
			if (!c) {
				cancelSelection();
				setError("Please enter your details again.");
				return Promise.resolve();
			}
			return submit(c.email, c.password, persona);
		},
		[submit, cancelSelection],
	);

	const cancel = useCallback(() => {
		credentials.current = null;
		cancelSelection();
	}, [cancelSelection]);

	return { submit, mfa, completeMfa, cancelMfa: () => setMfa(null), choosePersona, cancel, error, pending, selection, status: status as SessionStatus };
}
