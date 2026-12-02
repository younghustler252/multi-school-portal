"use client";

import { Radio as RadioPrimitive } from "@base-ui/react/radio";
import { RadioGroup as RadioGroupPrimitive } from "@base-ui/react/radio-group";
import { cn } from "@/lib/utils";

/*
| Choose exactly one of a few visible options (use Select for long lists). Arrow keys move between options.
| Each RadioGroupItem needs a visible label: wrap it in a <label> or use RadioOption below.
|
|   <RadioGroup value={v} onValueChange={setV} aria-label="Gender">
|     <RadioOption value="female" label="Female" />
|     <RadioOption value="male" label="Male" />
|   </RadioGroup>
*/

function RadioGroup({ className, ...props }: RadioGroupPrimitive.Props) {
	return <RadioGroupPrimitive data-slot="radio-group" className={cn("grid gap-2.5", className)} {...props} />;
}

function RadioGroupItem({ className, ...props }: RadioPrimitive.Root.Props) {
	return (
		<RadioPrimitive.Root
			data-slot="radio-group-item"
			className={cn(
				"relative grid size-4 shrink-0 place-items-center rounded-full border border-input outline-none transition-colors",
				"after:absolute after:-inset-2 pointer-coarse:size-5",
				"focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50",
				"disabled:cursor-not-allowed disabled:opacity-50",
				"aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20",
				"data-checked:border-primary dark:bg-input/30",
				className,
			)}
			{...props}
		>
			<RadioPrimitive.Indicator data-slot="radio-group-indicator" className="size-2 rounded-full bg-primary pointer-coarse:size-2.5" />
		</RadioPrimitive.Root>
	);
}

/** An item with its label and optional description, the whole row clickable. */
function RadioOption({ label, description, className, ...props }: RadioPrimitive.Root.Props & { label: string; description?: string }) {
	return (
		<label className={cn("flex cursor-pointer items-start gap-3 text-sm has-[[data-disabled]]:cursor-not-allowed has-[[data-disabled]]:opacity-70", className)}>
			<RadioGroupItem className="mt-0.5" {...props} />
			<span className="space-y-0.5">
				<span className="block font-medium leading-snug">{label}</span>
				{description && <span className="block text-muted-foreground">{description}</span>}
			</span>
		</label>
	);
}

export { RadioGroup, RadioGroupItem, RadioOption };
