"use client";

import { useState } from "react";
import { toast } from "sonner";
import { REVIEW_REASON_MAX, type DeskOverview, type ReviewWorkspace as Workspace } from "@schoolos/contracts";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { useDeskAction, useDeskWorkspace } from "../hooks/use-report-desk";
import { SELF_APPROVAL_NOTICE, actionLabel, workspaceControls } from "../lib/desk-actions";
import { elapsedLabel, failureOf } from "../lib/desk-model";
import { ClarificationPanel } from "./clarification-panel";
import { DeskError, DeskLoading } from "./desk-states";
import { FrozenContent } from "./frozen-content";
import { ReasonDialog } from "./reason-dialog";
import { ReassignDialog } from "./reassign-dialog";

interface Props { cardId: string | null; overview: DeskOverview; onClose: () => void }

/** The review workspace in a side sheet. It reads one card; every number, state and permission in it comes from the server's workspace response. */
export function ReviewWorkspaceSheet({ cardId, overview, onClose }: Props) {
	return (
		<Sheet open={!!cardId} onOpenChange={o => { if (!o) onClose(); }}>
			<SheetContent className="w-full overflow-y-auto sm:max-w-2xl">
				{cardId && <WorkspaceBody key={cardId} cardId={cardId} overview={overview} />}
			</SheetContent>
		</Sheet>
	);
}

type Dialogs = null | "return" | "return-approved" | "reassign";

function WorkspaceBody({ cardId, overview }: { cardId: string; overview: DeskOverview }) {
	const query = useDeskWorkspace(cardId);
	const act = useDeskAction();
	const [dialog, setDialog] = useState<Dialogs>(null);
	const [selfApproved, setSelfApproved] = useState(false);
	const [actionError, setActionError] = useState<string | null>(null);

	if (query.isPending) return <><SheetHeader><SheetTitle>Review</SheetTitle><SheetDescription>Loading the review workspace</SheetDescription></SheetHeader><div className="p-4"><DeskLoading label="Loading the review workspace" /></div></>;
	if (query.isError) {
		return <><SheetHeader><SheetTitle>Review</SheetTitle><SheetDescription>This review could not be opened</SheetDescription></SheetHeader><div className="p-4"><DeskError failure={failureOf(query.error)} onRetry={() => query.refetch()} /></div></>;
	}
	const ws = query.data;
	const controls = workspaceControls(ws);

	async function simple(action: "claim" | "approve", done: string) {
		setActionError(null);
		try {
			const result = await act.mutateAsync({ cardId, action });
			if (action === "approve" && "selfApproval" in result && result.selfApproval) setSelfApproved(true);
			toast.success(done);
		} catch (e) { setActionError(failureOf(e).message); }
	}

	return (
		<>
			<SheetHeader>
				<SheetTitle>{ws.card.student.name}</SheetTitle>
				<SheetDescription>{[ws.card.student.admissionNumber, ws.card.class?.name, `${ws.card.term.session}, ${ws.card.term.name}`].filter(Boolean).join(", ")}</SheetDescription>
			</SheetHeader>
			<div className="space-y-6 p-4">
				{selfApproved && <p role="status" className="rounded-lg border border-border bg-muted p-3 text-sm">{SELF_APPROVAL_NOTICE}</p>}
				{actionError && <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm">{actionError}</p>}

				<Controls controls={controls} busy={act.isPending} onClaim={() => void simple("claim", "Claimed for review.")} onApprove={() => void simple("approve", "Approved.")} onDialog={setDialog} />
				<WorkflowSection ws={ws} />
				<ContentSection ws={ws} />
				<ReadinessSection ws={ws} />
				<ClarificationPanel cardId={cardId} canSend={controls.clarify} />
				<HistorySection ws={ws} />
				<ReleasedSection ws={ws} />
			</div>

			<ReasonDialog open={dialog === "return"} title="Return to the teacher" description="The report card goes back for correction. The reason is required and is kept in the history."
				label="Reason for returning" confirmLabel="Return" maxLength={REVIEW_REASON_MAX}
				onSubmit={async reason => { await act.mutateAsync({ cardId, action: "return", reason }); toast.success("Returned for correction."); }} onClose={() => setDialog(null)} />
			<ReasonDialog open={dialog === "return-approved"} title="Return an approved report card" description="This withdraws the approval and sends the report card back for correction. The reason is required."
				label="Reason for returning" confirmLabel="Return" maxLength={REVIEW_REASON_MAX}
				onSubmit={async reason => { await act.mutateAsync({ cardId, action: "return-approved", reason }); toast.success("Returned for correction."); }} onClose={() => setDialog(null)} />
			<ReassignDialog open={dialog === "reassign"} reviewers={overview.filterOptions.reviewers} current={ws.workflow.reviewer}
				onSubmit={async (reviewerUserId, reason) => { await act.mutateAsync({ cardId, action: "reassign", reviewerUserId, reason }); toast.success("Reviewer changed."); }} onClose={() => setDialog(null)} />
		</>
	);
}

function Controls({ controls, busy, onClaim, onApprove, onDialog }: { controls: ReturnType<typeof workspaceControls>; busy: boolean; onClaim: () => void; onApprove: () => void; onDialog: (d: Dialogs) => void }) {
	const any = controls.claim || controls.approve || controls.return || controls.returnApproved || controls.reassign;
	if (!any) return <p className="text-sm text-muted-foreground">There is nothing for you to do on this report card at this step.</p>;
	return (
		<div role="group" aria-label="Review actions" className="flex flex-wrap gap-2">
			{controls.claim && <Button disabled={busy} onClick={onClaim}>Claim for review</Button>}
			{controls.approve && <Button disabled={busy} onClick={onApprove}>Approve</Button>}
			{controls.return && <Button variant="outline" disabled={busy} onClick={() => onDialog("return")}>Return with reason</Button>}
			{controls.returnApproved && <Button variant="outline" disabled={busy} onClick={() => onDialog("return-approved")}>Return approved report card</Button>}
			{controls.reassign && <Button variant="outline" disabled={busy} onClick={() => onDialog("reassign")}>Reassign reviewer</Button>}
		</div>
	);
}

const person = (p: { name: string | null } | null) => p?.name ?? "Unnamed";

function Section({ title, children }: { title: string; children: React.ReactNode }) {
	return <section aria-label={title} className="space-y-2"><h3 className="text-sm font-medium">{title}</h3>{children}</section>;
}

function WorkflowSection({ ws }: { ws: Workspace }) {
	const { workflow } = ws;
	const submitted = elapsedLabel(ws.current?.submittedAt, new Date());
	return (
		<Section title="Workflow">
			<dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
				<dt className="text-muted-foreground">State</dt><dd>{workflow.status ? actionLabel(workflow.status) : "No open revision"}</dd>
				<dt className="text-muted-foreground">Reviewer</dt><dd>{workflow.reviewer ? person(workflow.reviewer) : "Nobody has claimed it"}</dd>
				<dt className="text-muted-foreground">Approval</dt>
				<dd>
					{workflow.approvalEffective ? "Approved and in effect" : "No approval in effect"}
					{workflow.approvals.length > 0 && (
						<ul aria-label="Approval evidence" className="mt-1 space-y-0.5 text-xs text-muted-foreground">
							{workflow.approvals.map(a => <li key={a.actionId}>Approved by {person(a.by)}, {new Date(a.at).toLocaleString()}</li>)}
						</ul>
					)}
				</dd>
				{ws.current?.submittedBy && <><dt className="text-muted-foreground">Submitted by</dt><dd>{person(ws.current.submittedBy)}{submitted ? `, ${submitted}` : ""}</dd></>}
			</dl>
		</Section>
	);
}

function ContentSection({ ws }: { ws: Workspace }) {
	const cur = ws.current;
	if (!cur) return <Section title="Current revision"><p className="text-sm text-muted-foreground">There is no open revision. Families see only the released version, if any.</p></Section>;
	const c = cur.content;
	return (
		<Section title="Current revision">
			<p className="text-sm"><Badge variant="outline">Revision {cur.number}</Badge> <span className="text-muted-foreground">{cur.origin}{cur.basedOnNumber ? `, based on revision ${cur.basedOnNumber}` : ""}</span></p>
			{cur.amendmentReason && <p className="text-sm">Reason for this revision: {cur.amendmentReason}</p>}
			<dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
				<dt className="text-muted-foreground">Total score</dt><dd>{c.totalScore ?? "Not set"}</dd>
				<dt className="text-muted-foreground">Average</dt><dd>{c.averageScore ?? "Not set"}</dd>
				<dt className="text-muted-foreground">Position</dt><dd>{c.position != null ? `${c.position}${c.outOf != null ? ` of ${c.outOf}` : ""}` : "Not set"}</dd>
				<dt className="text-muted-foreground">Teacher remark</dt><dd className="whitespace-pre-wrap">{c.teacherRemark ?? "None"}</dd>
				<dt className="text-muted-foreground">Principal remark</dt><dd className="whitespace-pre-wrap">{c.principalRemark ?? "None"}</dd>
			</dl>
			<h4 className="pt-2 text-sm font-medium">Frozen content</h4>
			<FrozenContent snapshot={c.snapshot} />
		</Section>
	);
}

function ReadinessSection({ ws }: { ws: Workspace }) {
	const r = ws.readiness;
	return (
		<Section title="Readiness">
			{r.stale && <p className="text-sm">The source data has changed since this revision was prepared{r.staleReason ? `: ${r.staleReason}` : "."}</p>}
			{r.missingSubjects.length > 0 && <p className="text-sm">Missing required subjects: {r.missingSubjects.join(", ")}</p>}
			{r.blockers.length > 0 ? <ul className="list-disc space-y-1 pl-5 text-sm">{r.blockers.map(b => <li key={b.code}>{b.message}</li>)}</ul> : <p className="text-sm text-muted-foreground">No blockers.</p>}
			{r.readyForPublication && <p className="text-sm"><Badge variant="secondary">Ready for publication</Badge></p>}
		</Section>
	);
}

function HistorySection({ ws }: { ws: Workspace }) {
	return (
		<Section title="History">
			{ws.actions.length === 0 ? <p className="text-sm text-muted-foreground">No actions yet.</p> : (
				<ol className="space-y-2">
					{ws.actions.map(a => (
						<li key={a.id} className="rounded-lg border border-border p-3 text-sm">
							<p><span className="font-medium">{actionLabel(a.action)}</span>{a.actor ? ` by ${person(a.actor)}` : ""}{a.revisionNumber != null ? `, revision ${a.revisionNumber}` : ""}</p>
							{a.reason && <p className="mt-1 whitespace-pre-wrap">{a.reason}</p>}
							<p className="mt-1 text-xs text-muted-foreground">{new Date(a.at).toLocaleString()}</p>
						</li>
					))}
				</ol>
			)}
		</Section>
	);
}

function ReleasedSection({ ws }: { ws: Workspace }) {
	const { released } = ws;
	return (
		<Section title="Released to families">
			<p className="text-sm">{released.current ? `Revision ${released.current.number} is the version families see.` : "Nothing has been released yet."}</p>
			{released.history.length > 0 && (
				<ul className="space-y-1 text-sm text-muted-foreground">
					{released.history.map(h => <li key={h.number}>Revision {h.number}, {h.status}{h.releasedAt ? `, released ${new Date(h.releasedAt).toLocaleDateString()}` : ""}{h.amendmentReason ? `. ${h.amendmentReason}` : ""}</li>)}
				</ul>
			)}
		</Section>
	);
}
