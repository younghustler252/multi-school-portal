"use client";

import { useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { failureOf } from "../lib/desk-model";

interface Props {
	open: boolean; title: string; description?: string; label: string; confirmLabel: string; maxLength: number; extra?: ReactNode; extraReady?: boolean;
	onSubmit: (text: string) => Promise<unknown>; onClose: () => void;
}

/** One dialog for every action that needs the person's words: a reason (mandatory) or a clarification message. The server's refusal is shown in the dialog. */
export function ReasonDialog(props: Props) {
	return (
		<Dialog open={props.open} onOpenChange={o => { if (!o) props.onClose(); }}>
			<DialogContent>{props.open && <ReasonForm {...props} />}</DialogContent>
		</Dialog>
	);
}

function ReasonForm({ title, description, label, confirmLabel, maxLength, extra, extraReady = true, onSubmit, onClose }: Props) {
	const [text, setText] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const trimmed = text.trim();
	const ready = trimmed.length > 0 && trimmed.length <= maxLength && extraReady;

	async function submit() {
		setBusy(true); setError(null);
		try { await onSubmit(trimmed); onClose(); }
		catch (e) { setError(failureOf(e).message); }
		finally { setBusy(false); }
	}

	return (
		<form onSubmit={e => { e.preventDefault(); if (ready && !busy) void submit(); }} className="space-y-4">
			<DialogHeader>
				<DialogTitle>{title}</DialogTitle>
				{description && <DialogDescription>{description}</DialogDescription>}
			</DialogHeader>
			{extra}
			<div className="space-y-1">
				<label htmlFor="desk-reason-text" className="text-sm font-medium">{label}</label>
				<Textarea id="desk-reason-text" value={text} onChange={e => setText(e.target.value)} maxLength={maxLength} rows={4} aria-required="true" aria-describedby="desk-reason-count" />
				<p id="desk-reason-count" className="text-xs text-muted-foreground">{text.length} of {maxLength} characters</p>
			</div>
			{error && <p role="alert" className="text-sm text-destructive">{error}</p>}
			<DialogFooter>
				<Button type="button" variant="outline" onClick={onClose} disabled={busy}>Cancel</Button>
				<Button type="submit" disabled={!ready || busy}>{busy ? "Working..." : confirmLabel}</Button>
			</DialogFooter>
		</form>
	);
}
