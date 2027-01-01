"use client";

import { useState } from "react";
import type { DeskOverview, DeskPerson } from "@schoolos/contracts";
import { REVIEW_REASON_MAX } from "@schoolos/contracts";
import { ReasonDialog } from "./reason-dialog";
import { DeskEmpty } from "./desk-states";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";

type Reviewers = NonNullable<DeskOverview["filterOptions"]["reviewers"]>;
interface Props { open: boolean; reviewers: Reviewers | undefined; current: DeskPerson | null; onSubmit: (reviewerUserId: string, reason: string) => Promise<unknown>; onClose: () => void }

/**
 * Reassignment targets are only the reviewers who currently hold work in the Desk's scope (overview.filterOptions.reviewers). That is not a directory
 * of eligible reviewers: someone with no work right now cannot be chosen here, and the server (422) decides whether the chosen person may review.
 */
export function ReassignDialog({ open, reviewers, current, onSubmit, onClose }: Props) {
	const [target, setTarget] = useState("");
	const options = (reviewers ?? []).filter(r => r.userId !== current?.userId);

	if (options.length === 0) {
		return (
			<Dialog open={open} onOpenChange={o => { if (!o) onClose(); }}>
				<DialogContent>
					<DialogHeader><DialogTitle>Reassign reviewer</DialogTitle><DialogDescription>Choosing a new reviewer is not available right now.</DialogDescription></DialogHeader>
					<DeskEmpty title="No reviewers to choose from" hint="This list only has reviewers who currently hold report cards in the scope you are viewing, and there is no other reviewer in it." />
					<div className="flex justify-end"><Button variant="outline" onClick={onClose}>Close</Button></div>
				</DialogContent>
			</Dialog>
		);
	}

	return (
		<ReasonDialog open={open} title="Reassign reviewer" label="Reason for reassigning" confirmLabel="Reassign" maxLength={REVIEW_REASON_MAX}
			description="Choose who takes over this review and say why. The reason is kept in the history." extraReady={!!target}
			extra={(
				<div className="space-y-1">
					<label htmlFor="desk-reassign-target" className="text-sm font-medium">New reviewer</label>
					<select id="desk-reassign-target" value={target} onChange={e => setTarget(e.target.value)}
						className="h-9 w-full rounded-lg border border-input bg-background px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50">
						<option value="">Choose a reviewer</option>
						{options.map(r => <option key={r.userId} value={r.userId}>{r.name ?? "Unnamed reviewer"} ({r.count} in progress)</option>)}
					</select>
					<p className="text-xs text-muted-foreground">Only reviewers who currently hold report cards in the scope you are viewing are listed. This is not a list of everyone who could review; the server confirms the choice.</p>
				</div>
			)}
			onSubmit={reason => onSubmit(target, reason)} onClose={onClose} />
	);
}
