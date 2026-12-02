"use client";

import * as React from "react";
import { ChevronsUpDown } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { cn } from "@/lib/utils";

/*
| A select with a search box, for lists too long to scan (classes, subjects, staff, guardians). For a handful of options use Select.
| Single choice, controlled, options passed in: it fetches nothing. Filtering happens in the browser over the options given;
| for a very large or server-searched list, filter on the server and pass the result in (and set `shouldFilter={false}`).
*/

export interface ComboboxOption {
	value: string;
	label: string;
	/** Second line, e.g. an admission number. Also searchable. */
	description?: string;
	disabled?: boolean;
}

interface ComboboxProps extends Omit<React.ComponentProps<"button">, "value" | "onChange" | "children"> {
	options: ComboboxOption[];
	value: string | null;
	onValueChange: (value: string | null) => void;
	placeholder?: string;
	searchPlaceholder?: string;
	emptyText?: string;
	/** Allow choosing the selected option again to clear it. Default false. */
	clearable?: boolean;
	/** Turn off the built-in filter when the options are already filtered by the server. */
	shouldFilter?: boolean;
	onSearchChange?: (search: string) => void;
	loading?: boolean;
}

export function Combobox({
	options,
	value,
	onValueChange,
	placeholder = "Select…",
	searchPlaceholder = "Search…",
	emptyText = "No matches.",
	clearable = false,
	shouldFilter = true,
	onSearchChange,
	loading = false,
	className,
	disabled,
	...triggerProps
}: ComboboxProps) {
	const [open, setOpen] = React.useState(false);
	const selected = options.find((o) => o.value === value) ?? null;

	return (
		<Popover open={open} onOpenChange={setOpen}>
			<PopoverTrigger
				render={
					<button
						type="button"
						role="combobox"
						aria-expanded={open}
						aria-haspopup="listbox"
						disabled={disabled}
						{...triggerProps}
						className={cn(
							"flex h-10 pointer-coarse:h-11 w-full items-center justify-between gap-2 rounded-lg border border-input bg-transparent px-4 text-left text-base shadow-sm outline-none transition-colors md:text-sm",
							"focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring",
							"disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50",
							"aria-invalid:border-destructive aria-invalid:ring-1 aria-invalid:ring-destructive",
							"dark:bg-input/30",
							className,
						)}
					/>
				}
			>
				<span className={cn("truncate", !selected && "text-muted-foreground")}>{selected ? selected.label : placeholder}</span>
				<ChevronsUpDown aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
			</PopoverTrigger>

			<PopoverContent align="start" className="w-(--anchor-width) min-w-56 gap-0 p-0">
				<Command shouldFilter={shouldFilter}>
					<CommandInput placeholder={searchPlaceholder} aria-label={searchPlaceholder} onValueChange={onSearchChange} />
					<CommandList>
						<CommandEmpty>{loading ? "Searching…" : emptyText}</CommandEmpty>
						{options.map((o) => {
							const isSelected = o.value === value;
							return (
								<CommandItem
									key={o.value}
									value={o.value}
									keywords={[o.label, o.description ?? ""]}
									disabled={o.disabled}
									data-checked={isSelected}
									onSelect={() => {
										onValueChange(isSelected && clearable ? null : o.value);
										setOpen(false);
									}}
									className="pointer-coarse:py-2.5"
								>
									<span className="min-w-0 flex-1">
										<span className="block truncate">{o.label}</span>
										{o.description && <span className="block truncate text-xs text-muted-foreground">{o.description}</span>}
									</span>
								</CommandItem>
							);
						})}
					</CommandList>
				</Command>
			</PopoverContent>
		</Popover>
	);
}
