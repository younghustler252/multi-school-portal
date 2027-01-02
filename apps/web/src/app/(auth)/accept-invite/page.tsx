import { Suspense } from "react";
import type { Metadata } from "next";
import { AcceptInvite } from "@/features/auth/components/accept-invite";

// The URL carries a one-time token: never index it or send it on as a referrer.
export const metadata: Metadata = { title: "Accept invitation", robots: { index: false, follow: false }, referrer: "no-referrer" };

// useSearchParams() needs a Suspense boundary, or the production build cannot prerender this page.
export default function AcceptInvitePage() {
	return (
		<Suspense fallback={null}>
			<AcceptInvite />
		</Suspense>
	);
}
