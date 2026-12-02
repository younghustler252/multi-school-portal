import * as React from "react";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

/*
| Date field. Deliberately the browser's own date input rather than a calendar popup: it is keyboard and screen-reader
| accessible, opens the native picker on phones, follows the person's locale, and adds no dependency. The value is a
| "YYYY-MM-DD" string (or ""), exactly what the API and zod date strings expect.
| A custom calendar can replace this later without changing callers; add one only when a screen needs ranges or
| disabled days that the native control cannot express.
*/
type DateInputProps = Omit<React.ComponentProps<typeof Input>, "type"> & {
	/** Earliest allowed day, "YYYY-MM-DD". */
	min?: string;
	/** Latest allowed day, "YYYY-MM-DD". */
	max?: string;
};

export function DateInput({ className, ...props }: DateInputProps) {
	return <Input type="date" className={cn("tabular dark:scheme-dark", className)} {...props} />;
}
