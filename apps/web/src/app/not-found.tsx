import Link from "next/link";
import { Logo } from "@/components/layout/logo";
import { Button } from "@/components/ui/button";
import { PlatformName } from "@/components/layout/platform-name";
import { ROUTES } from "@/lib/routes";

export default function NotFound() {
	return (
		<div className="flex min-h-screen flex-col items-center justify-center bg-hero-radial px-4 text-center">
			<Link href={ROUTES.public.landing} className="mb-8 flex items-center gap-2">
				<Logo size={32} />
				<span className="font-semibold tracking-tight"><PlatformName /></span>
			</Link>

			<div className="text-6xl font-bold text-muted-foreground/30">404</div>
			<h1 className="mt-4 text-xl font-semibold tracking-tight">Page not found</h1>
			<p className="mt-2 max-w-sm text-sm text-muted-foreground">
				The page you&apos;re looking for doesn&apos;t exist or may have moved.
			</p>

			<Button className="mt-6" nativeButton={false} render={<Link href={ROUTES.public.landing}>Go home</Link>} />
		</div>
	);
}