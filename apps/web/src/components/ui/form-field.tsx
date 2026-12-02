"use client";

import { useId, type ReactNode } from "react";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";

/*
| One labelled form control: label, optional hint, the control, and the error, wired together for assistive tech.
| The control gets its id, aria-invalid and aria-describedby from the render prop, so the error is announced with the field:
|
|   <FormField label="Email" error={errors.email?.message} required>
|     {(field) => <Input type="email" autoComplete="email" {...field} {...register("email")} />}
|   </FormField>
|
| It owns layout only. Validation rules and messages stay in the form's zod schema; this component never decides what is valid.
*/

export interface FormFieldControlProps {
	id: string;
	"aria-invalid": true | undefined;
	"aria-describedby": string | undefined;
	"aria-required": true | undefined;
}

interface FormFieldProps {
	label: string;
	/** Shown under the control while there is no error. */
	hint?: string;
	/** The message to show, usually `errors.x?.message`. Empty or undefined means valid. */
	error?: string;
	/** Adds a "required" marker and aria-required. Does not validate anything. */
	required?: boolean;
	/** Something beside the label, e.g. a "Forgot password?" link. */
	labelAction?: ReactNode;
	className?: string;
	children: (control: FormFieldControlProps) => ReactNode;
}

export function FormField({ label, hint, error, required, labelAction, className, children }: FormFieldProps) {
	const id = useId();
	const hintId = `${id}-hint`;
	const errorId = `${id}-error`;
	const describedBy = [error ? errorId : null, hint && !error ? hintId : null].filter(Boolean).join(" ") || undefined;

	return (
		<div className={cn("space-y-1.5", className)}>
			<div className="flex items-center justify-between gap-2">
				<Label htmlFor={id}>
					{label}
					{required && (
						<span aria-hidden="true" className="text-destructive">
							*
						</span>
					)}
				</Label>
				{labelAction}
			</div>

			{children({
				id,
				"aria-invalid": error ? true : undefined,
				"aria-describedby": describedBy,
				"aria-required": required ? true : undefined,
			})}

			{error ? (
				<p id={errorId} className="text-xs text-destructive">
					{error}
				</p>
			) : hint ? (
				<p id={hintId} className="text-xs text-muted-foreground">
					{hint}
				</p>
			) : null}
		</div>
	);
}
