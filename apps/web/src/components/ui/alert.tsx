import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { CircleCheck, Info, OctagonAlert, TriangleAlert, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";

/*
| An inline message about the page or form it sits in. Colour is never the only signal: every variant has an icon.
|   - destructive and warning use role="alert" (announced at once); info and success use role="status" (announced politely).
|   - For a failed list or panel load use ErrorState; for a transient confirmation use a toast.
*/

const alertVariants = cva("relative flex w-full items-start gap-3 rounded-lg border px-4 py-3 text-sm", {
	variants: {
		variant: {
			info: "border-info/30 bg-info/10 text-foreground [&_[data-slot=alert-icon]]:text-info",
			success: "border-success/30 bg-success/10 text-foreground [&_[data-slot=alert-icon]]:text-success",
			warning: "border-warning/40 bg-warning/15 text-foreground [&_[data-slot=alert-icon]]:text-warning-foreground dark:[&_[data-slot=alert-icon]]:text-warning",
			destructive: "border-destructive/30 bg-destructive/10 text-foreground [&_[data-slot=alert-icon]]:text-destructive",
		},
	},
	defaultVariants: { variant: "info" },
});

type AlertVariant = NonNullable<VariantProps<typeof alertVariants>["variant"]>;

const ICONS: Record<AlertVariant, LucideIcon> = {
	info: Info,
	success: CircleCheck,
	warning: TriangleAlert,
	destructive: OctagonAlert,
};

interface AlertProps extends Omit<React.ComponentProps<"div">, "title"> {
	variant?: AlertVariant;
	title?: React.ReactNode;
	/** A button or link for the next step. */
	action?: React.ReactNode;
}

function Alert({ variant = "info", title, action, className, children, ...props }: AlertProps) {
	const Icon = ICONS[variant];
	return (
		<div
			data-slot="alert"
			role={variant === "destructive" || variant === "warning" ? "alert" : "status"}
			className={cn(alertVariants({ variant }), className)}
			{...props}
		>
			<Icon data-slot="alert-icon" aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
			<div className="min-w-0 flex-1 space-y-0.5">
				{title && <p className="font-medium">{title}</p>}
				{children && <div className="text-muted-foreground">{children}</div>}
			</div>
			{action && <div className="shrink-0">{action}</div>}
		</div>
	);
}

export { Alert, alertVariants };
