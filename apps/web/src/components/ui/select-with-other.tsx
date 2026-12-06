"use client";

import { useState } from "react";
import { Input } from "@/components/ui/input";
import {
	Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";

interface SelectWithOtherProps {
	options: readonly string[];
	value: string | undefined;
	onChange: (value: string) => void;
	placeholder?: string;
	otherLabel?: string;
}

export function SelectWithOther({ options, value, onChange, placeholder = "Select", otherLabel = "Other" }: SelectWithOtherProps) {
	const isKnownOption = value ? options.includes(value) : true;
	// A value that is not in the list is always shown as "Other" with that text; otherwise the person's own choice decides.
	const hasCustomValue = !isKnownOption && !!value;
	const [pickedOther, setPickedOther] = useState(false);
	const [typedOther, setOtherValue] = useState("");
	const showOther = pickedOther || hasCustomValue;
	const otherValue = hasCustomValue ? value : typedOther;

	function handleSelectChange(v: string | null) {
		if (v === otherLabel) {
			setPickedOther(true);
			onChange(otherValue);
		} else {
			setPickedOther(false);
			onChange(v ?? "");
		}
	}

	return (
		<div className="space-y-2">
			<Select value={showOther ? otherLabel : (value ?? "")} onValueChange={handleSelectChange}>
				<SelectTrigger>
					<SelectValue placeholder={placeholder}>
						{(v: string | null) => v || placeholder}
					</SelectValue>
				</SelectTrigger>
				<SelectContent>
					{options.map((opt) => <SelectItem key={opt} value={opt}>{opt}</SelectItem>)}
					<SelectItem value={otherLabel}>{otherLabel}</SelectItem>
				</SelectContent>
			</Select>

			{showOther && (
				<Input
					value={otherValue}
					onChange={(e) => {
						setPickedOther(true);
						setOtherValue(e.target.value);
						onChange(e.target.value);
					}}
					placeholder={`Enter ${otherLabel.toLowerCase()}…`}
				/>
			)}
		</div>
	);
}
