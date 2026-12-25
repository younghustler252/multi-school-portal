"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { Loader2 } from "lucide-react";
import { z } from "zod";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Logo } from "@/components/layout/logo";
import { PlatformName } from "@/components/layout/platform-name";
import { authApi } from "@/features/auth/services/auth.api";
import { acceptInviteSchema, type AcceptInviteFormValues } from "@/features/auth/schemas/accept-invite.schema";
import { describeInviteProblem, type InviteProblem } from "@/features/auth/lib/invite-errors";
import type { AcceptInviteDto, InvitePreview } from "@/features/auth/types/auth.types";
import { isApiError } from "@/lib/api/api-error";
import { ROUTES } from "@/lib/routes";
import { useAuthStore } from "@/stores/auth.store";

type Ended = Extract<InviteProblem, { kind: "closed" | "sign-in" }>;
type View =
	| { name: "loading" }
	| { name: "form"; preview: InvitePreview; resuming: boolean }
	| { name: "ended"; problem: Ended }
	| { name: "unavailable"; message: string }
	| { name: "done" };

const NO_TOKEN: Ended = { kind: "closed", title: "This link is incomplete", message: "Open the link in your invitation email again." };

const existingSchema = z.object({ password: z.string().min(1, "Enter your password") });

/** Where the preview stands. Never decides from `expiresAt`: the API answering at all means the invite is usable. */
async function loadPreview(token: string): Promise<View | { name: "problem"; problem: InviteProblem }> {
	const res = await authApi.validateInvite(token);
	// "resuming" only picks the wording: a past date on a usable preview means this account already started accepting.
	if (res.success) return { name: "form", preview: res.data, resuming: res.data.accountExists && Date.parse(res.data.expiresAt) < Date.now() };
	return { name: "problem", problem: describeInviteProblem(res.code ?? "UNKNOWN", res.message) };
}

export function AcceptInvite() {
	const router = useRouter();
	const searchParams = useSearchParams();
	// Held in memory only; taken out of the address bar so it is not left in history, screenshots or referrers.
	const [token] = useState(() => searchParams.get("token") ?? "");
	const [view, setView] = useState<View>(token ? { name: "loading" } : { name: "ended", problem: NO_TOKEN });
	const [error, setError] = useState<string | null>(null);

	const load = useCallback(async () => {
		setView({ name: "loading" });
		const next = await loadPreview(token);
		if (next.name !== "problem") return setView(next);
		const p = next.problem;
		setView(p.kind === "closed" || p.kind === "sign-in" ? { name: "ended", problem: p } : { name: "unavailable", message: p.message });
	}, [token]);

	const started = useRef(false);
	useEffect(() => {
		if (!token || started.current) return;
		started.current = true;
		window.history.replaceState(window.history.state, "", window.location.pathname);
		void load();
	}, [token, load]);

	const submitting = useRef(false);
	async function accept(dto: Omit<AcceptInviteDto, "token">) {
		if (submitting.current) return;
		submitting.current = true;
		setError(null);
		try {
			const outcome = await useAuthStore.getState().acceptInvite({ token, ...dto });
			if (outcome.status === "sign-in") {
				setView({ name: "ended", problem: { kind: "sign-in", title: "Your account is ready", message: "Sign in with your email and password." } });
				return;
			}
			setView({ name: "done" });
			router.replace(outcome.status === "ready" ? ROUTES.home : ROUTES.auth.changePassword);
		} catch (err) {
			const code = isApiError(err) ? err.code : "UNKNOWN";
			const fields = isApiError(err) ? Object.values(err.fieldErrors).join(" ") : "";
			const problem = describeInviteProblem(code, fields || (isApiError(err) ? err.message : ""));
			if (problem.kind === "closed" || problem.kind === "sign-in") return setView({ name: "ended", problem });
			setError(problem.message);
			if (problem.kind !== "retry") return;
			// Not confirmed: ask what state the invite is in now (finished, or an account now exists for this email).
			const next = await loadPreview(token);
			if (next.name === "form") setView(next);
			else if (next.name === "problem" && (next.problem.kind === "closed" || next.problem.kind === "sign-in")) {
				setView({ name: "ended", problem: next.problem });
			}
		} finally {
			submitting.current = false;
		}
	}

	if (view.name === "loading" || view.name === "done") {
		return (
			<Shell title={view.name === "done" ? "Signing you in" : "Checking your invitation"}>
				<Loader2 role="status" aria-label="Loading" className="mx-auto size-6 animate-spin text-muted-foreground" />
			</Shell>
		);
	}
	if (view.name === "unavailable") {
		return (
			<Shell title="We couldn't check your invitation" subtitle={view.message}>
				<Button className="w-full" onClick={() => void load()}>Try again</Button>
			</Shell>
		);
	}
	if (view.name === "ended") {
		return (
			<Shell title={view.problem.title} subtitle={view.problem.message}>
				{view.problem.kind === "sign-in" && (
					<Link href={ROUTES.auth.login} className="block text-center text-sm font-medium text-primary hover:underline">Go to sign in</Link>
				)}
			</Shell>
		);
	}

	const { preview, resuming } = view;
	return (
		<Shell title={`Join ${preview.schoolName}`} subtitle={`You're invited as ${preview.roleName}, using ${preview.email}.`}>
			{resuming && (
				<p className="mb-4 text-sm text-muted-foreground">
					You already started accepting this invitation. Enter the password for this account to finish.
				</p>
			)}
			{error && (
				<div role="alert" className="mb-4 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</div>
			)}
			{preview.accountExists
				? <ExistingAccountForm onSubmit={accept} />
				: <NewAccountForm onSubmit={accept} />}
		</Shell>
	);
}

type Submit = (dto: Omit<AcceptInviteDto, "token">) => Promise<void>;

function ExistingAccountForm({ onSubmit }: { onSubmit: Submit }) {
	const { register, handleSubmit, formState: { errors, isSubmitting } } = useForm<z.infer<typeof existingSchema>>({ resolver: zodResolver(existingSchema) });
	return (
		<form noValidate onSubmit={handleSubmit((v) => onSubmit({ password: v.password }))} className="space-y-4">
			<p className="text-sm">An account already uses this email. Enter its password to confirm it&apos;s you.</p>
			<Field id="password" label="Current password" type="password" autoComplete="current-password" error={errors.password?.message} {...register("password")} />
			<SubmitButton pending={isSubmitting}>Accept invitation</SubmitButton>
			<Link href={ROUTES.auth.forgotPassword} className="block text-center text-sm text-muted-foreground hover:text-foreground">Forgot password?</Link>
		</form>
	);
}

function NewAccountForm({ onSubmit }: { onSubmit: Submit }) {
	const { register, handleSubmit, formState: { errors, isSubmitting } } = useForm<AcceptInviteFormValues>({ resolver: zodResolver(acceptInviteSchema) });
	return (
		<form noValidate onSubmit={handleSubmit((v) => onSubmit({ ...v, phone: v.phone?.trim() || undefined }))} className="space-y-4">
			<Field id="firstName" label="First name" autoComplete="given-name" error={errors.firstName?.message} {...register("firstName")} />
			<Field id="lastName" label="Last name" autoComplete="family-name" error={errors.lastName?.message} {...register("lastName")} />
			<Field id="phone" label="Phone (optional)" type="tel" autoComplete="tel" error={errors.phone?.message} {...register("phone")} />
			<Field id="password" label="Choose a password" type="password" autoComplete="new-password" error={errors.password?.message} {...register("password")} />
			<Field id="confirmPassword" label="Confirm password" type="password" autoComplete="new-password" error={errors.confirmPassword?.message} {...register("confirmPassword")} />
			<SubmitButton pending={isSubmitting}>Create account and accept</SubmitButton>
		</form>
	);
}

function Field({ id, label, error, ...input }: { id: string; label: string; error?: string } & React.ComponentProps<typeof Input>) {
	return (
		<div className="space-y-1.5">
			<Label htmlFor={id}>{label}</Label>
			<Input id={id} aria-invalid={!!error} {...input} />
			{error && <p className="text-xs text-destructive">{error}</p>}
		</div>
	);
}

function SubmitButton({ pending, children }: { pending: boolean; children: ReactNode }) {
	return (
		<Button type="submit" className="w-full" disabled={pending}>
			{pending && <Loader2 className="size-4 animate-spin" />}
			{pending ? "Accepting…" : children}
		</Button>
	);
}

function Shell({ title, subtitle, children }: { title: string; subtitle?: string; children?: ReactNode }) {
	return (
		<div className="flex min-h-screen items-center justify-center bg-hero-radial px-4 py-10">
			<div className="w-full max-w-sm">
				<div className="mb-8 flex flex-col items-center text-center">
					<div className="flex items-center gap-2">
						<Logo size={36} />
						<span className="text-lg font-semibold"><PlatformName /></span>
					</div>
					<h1 className="mt-6 text-2xl font-semibold tracking-tight">{title}</h1>
					{subtitle && <p className="mt-1 break-words text-sm text-muted-foreground">{subtitle}</p>}
				</div>
				{children && <div className="rounded-2xl border border-border bg-card/80 p-6 backdrop-blur-sm">{children}</div>}
			</div>
		</div>
	);
}
