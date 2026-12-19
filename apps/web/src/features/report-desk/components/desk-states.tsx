import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import type { Failure } from "../lib/desk-model";

export function DeskLoading({ label }: { label: string }) {
	return (
		<div role="status" aria-live="polite" aria-label={label} className="space-y-3">
			<Skeleton className="h-16 w-full" />
			<Skeleton className="h-16 w-full" />
			<Skeleton className="h-16 w-full" />
			<span className="sr-only">{label}</span>
		</div>
	);
}

export function DeskEmpty({ title, hint, action }: { title: string; hint?: string; action?: ReactNode }) {
	return (
		<div className="rounded-xl border border-dashed border-border p-8 text-center">
			<p className="font-medium">{title}</p>
			{hint && <p className="mt-1 text-sm text-muted-foreground">{hint}</p>}
			{action && <div className="mt-4 flex justify-center">{action}</div>}
		</div>
	);
}

const TITLES: Record<Failure["kind"], string> = {
	forbidden: "You do not have access to this",
	not_found: "This could not be found",
	conflict: "This could not be done right now",
	invalid: "The request was not accepted",
	unreachable: "Cannot reach the server",
	unknown: "Something went wrong",
};

/** One layout for every failure; the message is the API's own text. Only temporary failures offer a retry. */
export function DeskError({ failure, onRetry }: { failure: Failure; onRetry?: () => void }) {
	const retryable = failure.kind === "unreachable" || failure.kind === "unknown";
	return (
		<div role="alert" className="rounded-xl border border-destructive/30 bg-destructive/5 p-6" data-kind={failure.kind}>
			<p className="font-medium">{TITLES[failure.kind]}</p>
			<p className="mt-1 text-sm text-muted-foreground">{failure.message}</p>
			{retryable && onRetry && <Button className="mt-4" variant="outline" onClick={onRetry}>Try again</Button>}
		</div>
	);
}
