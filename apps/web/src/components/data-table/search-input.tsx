"use client";

import { Search, X } from "lucide-react";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

interface SearchInputProps {
	value: string;
	onChange: (value: string) => void;
	/** Also the accessible name. Say what is searched: "Search by name or admission number". */
	placeholder: string;
	className?: string;
}

/** Search box for list pages. The caller debounces and resets its page; this only renders and reports typing. */
export function SearchInput({ value, onChange, placeholder, className }: SearchInputProps) {
	return (
		<div className={cn("relative w-full max-w-sm", className)}>
			<Search aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
			<Input
				type="search"
				value={value}
				onChange={(e) => onChange(e.target.value)}
				placeholder={placeholder}
				aria-label={placeholder}
				className="pl-9 pr-9 [&::-webkit-search-cancel-button]:hidden"
			/>
			{value && (
				<button
					type="button"
					onClick={() => onChange("")}
					aria-label="Clear search"
					className="absolute right-1.5 top-1/2 grid size-7 -translate-y-1/2 place-items-center rounded-md text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:size-9"
				>
					<X aria-hidden="true" className="size-4" />
				</button>
			)}
		</div>
	);
}
