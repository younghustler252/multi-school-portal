"use client";

import { useState } from "react";
import { toast } from "sonner";
import { CLARIFICATION_MAX } from "@schoolos/contracts";
import { Button } from "@/components/ui/button";
import { useDeskAction, useDeskClarifications } from "../hooks/use-report-desk";
import { failureOf } from "../lib/desk-model";
import { DeskError, DeskLoading } from "./desk-states";
import { ReasonDialog } from "./reason-dialog";

/** The clarification exchange for one card, oldest first as the server sent it, and the way to add to it. */
export function ClarificationPanel({ cardId, canSend }: { cardId: string; canSend: boolean }) {
	const query = useDeskClarifications(cardId);
	const act = useDeskAction();
	const [open, setOpen] = useState(false);

	return (
		<section aria-label="Clarifications" className="space-y-2">
			<div className="flex items-center justify-between gap-2">
				<h3 className="text-sm font-medium">Clarifications</h3>
				{canSend && <Button size="sm" variant="outline" onClick={() => setOpen(true)}>Send clarification</Button>}
			</div>
			{query.isPending ? <DeskLoading label="Loading clarifications" />
				: query.isError ? <DeskError failure={failureOf(query.error)} onRetry={() => query.refetch()} />
				: query.data.clarifications.length === 0 ? <p className="text-sm text-muted-foreground">No clarifications yet.</p>
				: (
					<ul className="space-y-2">
						{query.data.clarifications.map(c => (
							<li key={c.id} className="rounded-lg border border-border p-3 text-sm">
								<p className="whitespace-pre-wrap">{c.message}</p>
								<p className="mt-1 text-xs text-muted-foreground">Revision {c.revisionNumber}, {new Date(c.createdAt).toLocaleString()}</p>
							</li>
						))}
					</ul>
				)}
			<ReasonDialog open={open} title="Send a clarification" description="It is kept with the review history." label="Message" confirmLabel="Send" maxLength={CLARIFICATION_MAX}
				onSubmit={async message => { await act.mutateAsync({ cardId, action: "clarify", message }); toast.success("Clarification sent."); }} onClose={() => setOpen(false)} />
		</section>
	);
}
