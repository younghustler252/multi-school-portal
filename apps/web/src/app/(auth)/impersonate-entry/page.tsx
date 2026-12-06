"use client";

import { Suspense, useEffect, useRef } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Loader2 } from "lucide-react";
import { authApi } from "@/features/auth/services/auth.api";
import { useAuthStore } from "@/stores/auth.store";
import { resolveDestination } from "@/lib/auth/destination";
import { ROUTES } from "@/lib/routes";

function ImpersonateEntry() {
	const router = useRouter();
	const searchParams = useSearchParams();
	const ticket = searchParams.get("ticket");
	const started = useRef(false);

	useEffect(() => {
		// The ticket is single use: never run the exchange twice (React strict mode mounts effects twice in development).
		if (started.current) return;
		started.current = true;

		async function exchange() {
			if (!ticket) {
				router.replace(ROUTES.auth.login);
				return;
			}
			// Trades the one-time ticket for a real HttpOnly session cookie scoped to THIS school host.
			const res = await authApi.exchangeImpersonationToken(ticket);
			if (!res.success) {
				router.replace(ROUTES.auth.login);
				return;
			}
			const store = useAuthStore.getState();
			store.endSession("logout"); // forget any previous session before reading the impersonated one
			useAuthStore.setState({ status: "loading" });
			await store.bootstrap();
			const { profile, permissions } = useAuthStore.getState();
			router.replace(profile && permissions ? resolveDestination(profile, permissions) : ROUTES.auth.login);
		}
		void exchange();
	}, [ticket, router]);

	return (
		<div className="flex min-h-screen items-center justify-center bg-hero-radial">
			<Loader2 className="size-8 animate-spin text-muted-foreground" />
		</div>
	);
}

// useSearchParams() needs a Suspense boundary, or the production build cannot prerender this page.
export default function ImpersonateEntryPage() {
	return (
		<Suspense
			fallback={
				<div className="flex min-h-screen items-center justify-center bg-hero-radial">
					<Loader2 className="size-8 animate-spin text-muted-foreground" />
				</div>
			}
		>
			<ImpersonateEntry />
		</Suspense>
	);
}
