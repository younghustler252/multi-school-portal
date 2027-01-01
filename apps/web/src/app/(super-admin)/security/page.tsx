"use client";

import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { authApi } from "@/features/auth/services/auth.api";
import { RecoveryCodes } from "@/features/auth/components/recovery-codes";
import { usePlatformAdmins } from "@/features/super-admin/hooks/use-super-admin";
import { isApiError } from "@/lib/api/api-error";
import { useAuthStore } from "@/stores/auth.store";

/** Two-step sign-in: new recovery codes, and setup codes for administrators who have never set it up. */
export default function PlatformSecurityPage() {
	const [codes, setCodes] = useState<string[] | null>(null);
	const [grant, setGrant] = useState<{ email: string; code: string } | null>(null);
	const [search, setSearch] = useState("");
	const ownId = useAuthStore((s) => s.user?.id);
	const accounts = usePlatformAdmins(search.trim().length >= 3 ? search.trim() : undefined);
	// A setup code can only go to another active platform administrator (the API enforces this too).
	const admins = (accounts.data ?? []).filter((u) => u.id !== ownId && u.isActive && u.platformMember?.status === "active");
	const [target, setTarget] = useState("");
	// Only someone currently in the list can be chosen, so a search can never leave a hidden person selected.
	const selected = admins.find((u) => u.id === target);
	const [codeA, setCodeA] = useState("");
	const [codeB, setCodeB] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [pending, setPending] = useState(false);

	async function run(event: FormEvent, action: () => Promise<{ success: boolean; message?: string }>) {
		event.preventDefault();
		if (pending) return;
		setPending(true);
		setError(null);
		try {
			const res = await action();
			if (!res.success) setError(res.message ?? "That did not work.");
		} catch (err) {
			setError(isApiError(err) ? err.message : "Something went wrong. Please try again.");
		} finally {
			setPending(false);
			setCodeA("");
			setCodeB("");
		}
	}

	const newCodes = (e: FormEvent) => run(e, async () => {
		const res = await authApi.mfaRegenerateCodes(codeA.trim());
		if (res.success) setCodes(res.data.recoveryCodes);
		return res;
	});
	const issue = (e: FormEvent) => run(e, async () => {
		setGrant(null);
		if (!selected) return { success: false, message: "Choose an administrator." };
		const { id, email } = selected;
		const res = await authApi.mfaIssueAdminGrant(id, codeB.trim());
		if (res.success) setGrant({ email, code: res.data.grant });
		return res;
	});

	return (
		<div className="max-w-xl space-y-8 p-4">
			<h1 className="text-2xl font-semibold tracking-tight">Two-step sign-in</h1>
			{error && <div role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</div>}

			<section className="space-y-3">
				<h2 className="font-medium">New recovery codes</h2>
				<p className="text-sm text-muted-foreground">This replaces all your old codes.</p>
				<form onSubmit={newCodes} className="space-y-3">
					<Label htmlFor="own-code">Your 6-digit code</Label>
					<Input id="own-code" inputMode="numeric" autoComplete="one-time-code" required value={codeA} onChange={(e) => setCodeA(e.target.value)} />
					<Button type="submit" disabled={pending}>Generate new codes</Button>
				</form>
				{codes && <RecoveryCodes codes={codes} />}
			</section>

			<section className="space-y-3">
				<h2 className="font-medium">Set up another administrator</h2>
				<p className="text-sm text-muted-foreground">The setup code is valid for 15 minutes. Give it to that person yourself.</p>
				<form onSubmit={issue} className="space-y-3">
					<Label htmlFor="find">Find by name or email</Label>
					<Input id="find" value={search} onChange={(e) => { setSearch(e.target.value); setTarget(""); }} />
					<Label htmlFor="target">Administrator</Label>
					<select id="target" required value={selected?.id ?? ""} onChange={(e) => setTarget(e.target.value)} className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm">
						<option value="">Choose…</option>
						{admins.map((u) => {
							const name = [u.firstName, u.lastName].filter(Boolean).join(" ");
							return <option key={u.id} value={u.id}>{name ? `${name} (${u.email})` : u.email}</option>;
						})}
					</select>
					{accounts.isError && <p role="alert" className="text-sm text-destructive">Could not load the administrators. You may not have permission to view them.</p>}
					{accounts.isSuccess && admins.length === 0 && <p className="text-sm text-muted-foreground">No other active administrator found.</p>}
					<Label htmlFor="their-code">Your 6-digit code</Label>
					<Input id="their-code" inputMode="numeric" autoComplete="one-time-code" required value={codeB} onChange={(e) => setCodeB(e.target.value)} />
					<Button type="submit" disabled={pending || !selected}>Issue setup code</Button>
				</form>
				{grant && <p className="text-sm">Setup code for {grant.email}: <code className="rounded bg-muted px-2 py-1">{grant.code}</code></p>}
			</section>
		</div>
	);
}
