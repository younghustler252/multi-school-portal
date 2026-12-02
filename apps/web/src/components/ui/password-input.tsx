"use client";

import * as React from "react";
import { Eye, EyeOff } from "lucide-react";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

type PasswordInputProps = Omit<React.ComponentProps<typeof Input>, "type">;

/**
 * Password field with a show/hide toggle. Pass autoComplete yourself ("current-password" to log in, "new-password" to set one)
 * so password managers behave. The toggle is a real button with a pressed state; it never changes the value.
 */
export function PasswordInput({ className, disabled, ...props }: PasswordInputProps) {
	const [visible, setVisible] = React.useState(false);

	return (
		<div className="relative">
			<Input type={visible ? "text" : "password"} disabled={disabled} className={cn("pr-11", className)} {...props} />
			<button
				type="button"
				onClick={() => setVisible((v) => !v)}
				disabled={disabled}
				aria-label="Show password"
				aria-pressed={visible}
				className="absolute right-1.5 top-1/2 grid size-8 -translate-y-1/2 place-items-center rounded-md text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 pointer-coarse:size-10"
			>
				{visible ? <EyeOff aria-hidden="true" className="size-4" /> : <Eye aria-hidden="true" className="size-4" />}
			</button>
		</div>
	);
}
