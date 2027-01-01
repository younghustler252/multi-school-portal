"use client";

import { useState } from "react";
import { toast } from "sonner";
import { CLARIFICATION_MAX, type DeskOverview, type DeskQueueRow } from "@schoolos/contracts";
import { Button } from "@/components/ui/button";
import { useDeskAction } from "../hooks/use-report-desk";
import { ROW_ACTIONS, ROW_ACTION_DONE, ROW_ACTION_LABELS, type RowAction } from "../lib/desk-actions";
import { failureOf } from "../lib/desk-model";
import { ReasonDialog } from "./reason-dialog";

interface Props { row: DeskQueueRow; overview: DeskOverview; onOpen: (cardId: string) => void }

/**
 * Controls on a queue row. Staff who prepare report cards get what the row's stage allows; whether this person may do it is the server's decision,
 * so a refusal (403, 409) is shown as a message and the row is refreshed. The review workspace is offered only when the server says the caller can review.
 */
export function DeskRowActions({ row, overview, onOpen }: Props) {
	const act = useDeskAction();
	const [clarifying, setClarifying] = useState(false);
	const cardId = row.cardId;
	if (!cardId) return null;
	const actions = ROW_ACTIONS[row.stage];

	async function run(action: Exclude<RowAction, "clarify">) {
		try {
			await act.mutateAsync({ cardId: cardId!, action });
			toast.success(ROW_ACTION_DONE[action]);
		} catch (e) {
			toast.error(failureOf(e).message);
		}
	}

	return (
		<>
			{overview.can.review && <Button variant="outline" size="sm" onClick={() => onOpen(cardId)} aria-label={`Open review for ${row.student.name}`}>Open review</Button>}
			{actions.map(a => a === "clarify"
				? <Button key={a} variant="outline" size="sm" disabled={act.isPending} onClick={() => setClarifying(true)} aria-label={`${ROW_ACTION_LABELS[a]} for ${row.student.name}`}>{ROW_ACTION_LABELS[a]}</Button>
				: <Button key={a} variant="outline" size="sm" disabled={act.isPending} onClick={() => void run(a)} aria-label={`${ROW_ACTION_LABELS[a]}: ${row.student.name}`}>{ROW_ACTION_LABELS[a]}</Button>)}
			<ReasonDialog open={clarifying} title="Send a clarification" description={`About ${row.student.name}'s report card. It is kept with the review history.`}
				label="Message" confirmLabel="Send" maxLength={CLARIFICATION_MAX}
				onSubmit={async message => { await act.mutateAsync({ cardId, action: "clarify", message }); toast.success("Clarification sent."); }} onClose={() => setClarifying(false)} />
		</>
	);
}
