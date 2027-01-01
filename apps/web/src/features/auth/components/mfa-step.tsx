"use client";

import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import QRCode from "qrcode";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { authApi } from "@/features/auth/services/auth.api";
import { RecoveryCodes } from "@/features/auth/components/recovery-codes";
import { isApiError } from "@/lib/api/api-error";

interface Props {
	challenge: string;
	enrol: boolean;
	/** The API has set the session cookies; enter the app. */
	onSignedIn: (mustChangePassword: boolean) => void | Promise<void>;
	onCancel: () => void;
}

/** The second step of an administrator sign-in. Codes and secrets live only in this component's memory. */
export function MfaStep({ challenge, enrol, onSignedIn, onCancel }: Props) {
	const [grant, setGrant] = useState("");
	const [code, setCode] = useState("");
	const [useRecovery, setUseRecovery] = useState(false);
	const [setup, setSetup] = useState<{ secret: string; otpauthUri: string } | null>(null);
	const [qr, setQr] = useState<string | null>(null);
	const [codes, setCodes] = useState<{ list: string[]; mustChangePassword: boolean } | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [pending, setPending] = useState(false);

	useEffect(() => {
		if (!setup) return;
		let live = true;
		QRCode.toDataURL(setup.otpauthUri, { margin: 1, width: 200 }).then((url) => live && setQr(url), () => undefined);
		return () => { live = false; };
	}, [setup]);

	async function run(action: () => Promise<void>) {
		if (pending) return;
		setPending(true);
		setError(null);
		try {
			await action();
		} catch (err) {
			setError(isApiError(err) ? err.message : "Something went wrong. Please try again.");
		} finally {
			setPending(false);
		}
	}
	type Answer<T> = { success: true; data: T } | { success: false; message: string };
	const call = <T,>(request: Promise<Answer<T>>, then: (data: T) => void | Promise<void>) =>
		run(async () => {
			const res = await request;
			if (!res.success) { setCode(""); setError(res.message); return; }
			await then(res.data);
		});

	function submit(event: FormEvent) {
		event.preventDefault();
		if (enrol && !setup) {
			void call(authApi.mfaEnrolStart({ challenge, grant: grant.trim() }), (data) => { setGrant(""); setSetup(data); });
		} else if (enrol) {
			void call(authApi.mfaEnrolConfirm({ challenge, code: code.trim() }), (data) => {
				setSetup(null);
				setQr(null);
				setCodes({ list: data.recoveryCodes, mustChangePassword: data.user.mustChangePassword });
			});
		} else {
			const factor = useRecovery ? { recoveryCode: code.trim() } : { code: code.trim() };
			void call(authApi.mfaVerify({ challenge, ...factor }), (data) => onSignedIn(data.user.mustChangePassword));
		}
	}

	if (codes) {
		return (
			<Shell title="Save your recovery codes">
				<RecoveryCodes codes={codes.list} />
				<Button className="w-full" onClick={() => void onSignedIn(codes.mustChangePassword)}>I have saved them — continue</Button>
			</Shell>
		);
	}

	const askingGrant = enrol && !setup;
	const label = askingGrant ? "Setup code" : useRecovery ? "Recovery code" : "6-digit code from your authenticator app";
	return (
		<Shell title={enrol ? "Set up two-step sign-in" : "Two-step sign-in"}>
			{askingGrant && <p className="text-sm text-muted-foreground">Enter the one-time setup code you were given by the person who manages administrators.</p>}
			{setup && (
				<div className="space-y-2 text-center text-sm">
					<p>Scan this with your authenticator app, or type the key.</p>
					{/* eslint-disable-next-line @next/next/no-img-element */}
					{qr && <img src={qr} alt="QR code for your authenticator app" className="mx-auto size-48" />}
					<code className="block break-all rounded bg-muted px-2 py-1">{setup.secret}</code>
				</div>
			)}
			<form onSubmit={submit} className="space-y-4">
				{error && <div role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</div>}
				<div className="space-y-1.5">
					<Label htmlFor="mfa-input">{label}</Label>
					<Input
						id="mfa-input"
						autoFocus
						required
						autoComplete={askingGrant || useRecovery ? "off" : "one-time-code"}
						inputMode={askingGrant || useRecovery ? "text" : "numeric"}
						value={askingGrant ? grant : code}
						onChange={(e) => (askingGrant ? setGrant : setCode)(e.target.value)}
					/>
				</div>
				<Button type="submit" className="w-full" disabled={pending}>{pending ? "Checking…" : "Continue"}</Button>
			</form>
			{!enrol && (
				<button type="button" className="block w-full text-center text-sm text-muted-foreground hover:text-foreground"
					onClick={() => { setUseRecovery(!useRecovery); setCode(""); setError(null); }}>
					{useRecovery ? "Use my authenticator app instead" : "Lost your phone? Use a recovery code"}
				</button>
			)}
			<button type="button" className="block w-full text-center text-sm text-muted-foreground hover:text-foreground" onClick={onCancel}>Back to sign in</button>
		</Shell>
	);
}

function Shell({ title, children }: { title: string; children: ReactNode }) {
	return (
		<div className="flex min-h-screen items-center justify-center bg-hero-radial px-4 py-10">
			<div className="w-full max-w-sm space-y-4 rounded-2xl border border-border bg-card/80 p-6 backdrop-blur-sm">
				<h1 className="text-center text-xl font-semibold tracking-tight">{title}</h1>
				{children}
			</div>
		</div>
	);
}
