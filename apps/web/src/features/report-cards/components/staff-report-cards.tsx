"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { ClipboardCheck, Loader2, Pencil, Plus, Send } from "lucide-react";
import { toast } from "sonner";
import type { ReportCardListItem } from "@schoolos/contracts";
import { PageHeader } from "@/components/layout/page-header";
import { Button, buttonVariants } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useAccess } from "@/lib/use-access";
import { ROUTES } from "@/lib/routes";
import { useCurrentSession } from "@/features/school/hooks/use-sessions";
import { useClasses } from "@/features/classes/hooks/use-classes";
import { useMyClasses } from "@/features/staff/hooks/use-my-classes";
import { useClassReportCards, useGenerateClassReportCards, usePublishReportCards, useSaveReportCardRemarks, useStaffReportCardDetail } from "../hooks/use-report-cards";
import { PdfViewerButton } from "./pdf-viewer-button";
import { ReportCardPreviewDialog } from "./report-card-preview-dialog";
import { ReportExportDialog } from "./report-export-dialog";
import { REPORT_CARD_STATUS_LABELS, REPORT_CARD_STATUS_VARIANT } from "../constants/report-card-labels";

const REASONS: Record<string, string> = {
	not_found: "not found", already_published: "already published", not_generated: "not generated yet", stale: "marks changed after it was built: rebuild it",
	blocked: "not ready to release (it must be approved in the Report desk first)", not_published: "not published",
};
const message = (e: unknown, fallback: string) => (e as { message?: string })?.message || fallback;

/*
| STAFF REPORT CARDS (school and teaching). Only real routes: list a class (GET /report-cards), build drafts (POST /generate), remarks (PUT /:id/remarks), publish approved cards (POST /publish {ids}).
| Submitting, reviewing, approving and returning cards happen in the Report desk (linked below); nothing here bypasses that lifecycle, and the API still refuses to release a card that is not approved.
*/
export function StaffReportCards({ mode }: { mode: "school" | "teaching" }) {
	const me = useAccess();
	const { data: session } = useCurrentSession();
	const termId = session?.currentTerm?.id;
	const all = useClasses(undefined, mode === "school");
	const mine = useMyClasses(mode === "teaching");
	const classes = useMemo(
		() => mode === "teaching" ? (mine.data?.classesAsClassTeacher ?? []).map((c) => ({ id: c.classId, name: c.className })) : (all.data ?? []).map((c) => ({ id: c.id, name: c.name })),
		[mode, mine.data, all.data],
	);
	const [classId, setClassId] = useState("");
	const [selected, setSelected] = useState<string[]>([]);
	const [previewId, setPreviewId] = useState<string | null>(null);
	const [remarkFor, setRemarkFor] = useState<ReportCardListItem | null>(null);
	const list = useClassReportCards({ termId, classId }, !!termId && !!classId);
	const generate = useGenerateClassReportCards();
	const publish = usePublishReportCards();
	const canGenerate = me.can("report_cards.generate"), canPublish = me.can("report_cards.publish");
	const cards = list.data?.cards ?? [];
	const drafts = cards.filter((c) => c.status === "draft");
	const deskHref = mode === "teaching" ? ROUTES.teaching.reportDesk : ROUTES.school.reportDesk;

	async function build() {
		if (!termId || !classId) return;
		try {
			const r = await generate.mutateAsync({ classId, termId });
			toast.success(`Drafts built: ${r.created} new, ${r.updated} updated${r.skipped.length ? `, ${r.skipped.length} skipped` : ""}`);
		} catch (e) { toast.error(message(e, "Couldn't build the report cards")); }
	}
	async function release() {
		if (selected.length === 0) return;
		try {
			const r = await publish.mutateAsync({ ids: selected });
			const failed = r.results.filter((x) => !x.ok);
			if (r.published > 0) toast.success(`${r.published} published${r.guardiansTold ? `; ${r.guardiansTold} guardians told` : ""}`);
			if (failed.length > 0) toast.error(`${failed.length} not published: ${[...new Set(failed.map((f) => REASONS[f.reason ?? ""] ?? "not ready"))].join("; ")}`);
			setSelected([]);
		} catch (e) { toast.error(message(e, "Couldn't publish")); }
	}

	return (
		<>
			<PageHeader
				title="Report cards"
				description="Build drafts, add remarks and publish approved cards. Review and approval happen in the Report desk."
				actions={
					<div className="flex flex-col gap-2 sm:flex-row">
						<Link href={deskHref} className={buttonVariants({ variant: "outline" })}><ClipboardCheck className="size-4" /> Report desk</Link>
						{mode === "school" && <ReportExportDialog />}
						{canPublish && <Button variant="outline" onClick={release} disabled={selected.length === 0 || publish.isPending}>{publish.isPending ? <Loader2 className="size-4 animate-spin" /> : <Send className="size-4" />} Publish selected ({selected.length})</Button>}
						{canGenerate && <Button onClick={build} disabled={!termId || !classId || generate.isPending}>{generate.isPending ? <Loader2 className="size-4 animate-spin" /> : <Plus className="size-4" />} Build drafts</Button>}
					</div>
				}
			/>
			<div className="mb-6 max-w-xs space-y-1.5">
				<label htmlFor="rc-class" className="text-xs text-muted-foreground">Class</label>
				<select id="rc-class" className="h-9 w-full rounded-md border border-border bg-background px-2 text-sm" value={classId} onChange={(e) => { setClassId(e.target.value); setSelected([]); }}>
					<option value="">Select a class</option>
					{classes.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
				</select>
			</div>
			{!termId && <p className="text-sm text-muted-foreground">No current term set.</p>}
			{mode === "teaching" && !mine.isLoading && classes.length === 0 && <p className="text-sm text-muted-foreground">You&apos;re not a class teacher for any class. Report cards are prepared by each class&apos;s homeroom teacher.</p>}
			{termId && classId && list.isLoading && <Skeleton className="h-64 rounded-xl" />}
			{termId && classId && !list.isLoading && cards.length === 0 && <p className="text-sm text-muted-foreground">No report cards for this class yet.{canGenerate ? " Build drafts to start." : ""}</p>}
			{cards.length > 0 && (
				<div className="overflow-hidden rounded-xl border border-border bg-card/60">
					<table className="w-full text-sm">
						<thead className="bg-muted/40 text-xs text-muted-foreground">
							<tr>
								{canPublish && <th className="w-10 px-3 py-3"><span className="sr-only">Select</span></th>}
								<th className="px-4 py-3 text-left">Student</th>
								<th className="px-4 py-3 text-center">Average</th>
								<th className="px-4 py-3 text-center">Position</th>
								<th className="px-4 py-3 text-center">Status</th>
								<th className="px-4 py-3 text-right">Actions</th>
							</tr>
						</thead>
						<tbody>
							{cards.map((rc) => (
								<tr key={rc.id} className="border-t border-border">
									{canPublish && <td className="px-3 py-3">{rc.status === "draft" && <input type="checkbox" aria-label={`Select ${rc.student.name}`} checked={selected.includes(rc.id)} onChange={(e) => setSelected((s) => e.target.checked ? [...s, rc.id] : s.filter((x) => x !== rc.id))} />}</td>}
									<td className="px-4 py-3 font-medium">{rc.student.name}{rc.stale && <span className="ml-2 text-xs text-muted-foreground">(marks changed)</span>}</td>
									<td className="px-4 py-3 text-center">{rc.averageScore ?? "—"}</td>
									<td className="px-4 py-3 text-center">{rc.position ? `${rc.position}/${rc.outOf}` : "—"}</td>
									<td className="px-4 py-3 text-center"><Badge variant={REPORT_CARD_STATUS_VARIANT[rc.status]}>{REPORT_CARD_STATUS_LABELS[rc.status]}</Badge></td>
									<td className="px-4 py-3">
										<div className="flex justify-end gap-2">
											<PdfViewerButton onClick={() => setPreviewId(rc.id)} />
											{rc.status === "draft" && (canGenerate || me.can("report_cards.principal_remark")) && <Button size="sm" variant="outline" onClick={() => setRemarkFor(rc)}><Pencil className="size-3.5" /> Remarks</Button>}
										</div>
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			)}
			{drafts.length > 0 && canPublish && <p className="mt-2 text-xs text-muted-foreground">Only cards approved in the Report desk can be published; the rest are refused with the reason.</p>}
			<RemarksDialog key={remarkFor?.id ?? "none"} card={remarkFor} onClose={() => setRemarkFor(null)} canTeacher={canGenerate} canPrincipal={me.can("report_cards.principal_remark")} />
			<ReportCardPreviewDialog reportCardId={previewId} studentName={cards.find((c) => c.id === previewId)?.student.name} onOpenChange={(o) => !o && setPreviewId(null)} />
		</>
	);
}

function RemarksDialog({ card, onClose, canTeacher, canPrincipal }: { card: ReportCardListItem | null; onClose: () => void; canTeacher: boolean; canPrincipal: boolean }) {
	const save = useSaveReportCardRemarks();
	const detail = useStaffReportCardDetail(card?.id ?? null);
	const savedTeacher = detail.data?.teacherRemark ?? "", savedPrincipal = detail.data?.principalRemark ?? "";
	const [typed, setTyped] = useState<{ teacher?: string; principal?: string }>({});
	const teacher = typed.teacher ?? savedTeacher, principal = typed.principal ?? savedPrincipal;
	const setTeacher = (v: string) => setTyped((t) => ({ ...t, teacher: v }));
	const setPrincipal = (v: string) => setTyped((t) => ({ ...t, principal: v }));
	const teacherChanged = canTeacher && teacher.trim() !== savedTeacher.trim();
	const principalChanged = canPrincipal && principal.trim() !== savedPrincipal.trim();
	async function submit() {
		if (!card || !detail.data) return;
		try {
			await save.mutateAsync({ id: card.id, ...(teacherChanged ? { teacherRemark: teacher.trim() || null } : {}), ...(principalChanged ? { principalRemark: principal.trim() || null } : {}) });
			toast.success("Remarks saved"); onClose();
		} catch (e) { toast.error(message(e, "Couldn't save the remarks")); }
	}
	return (
		<Dialog open={!!card} onOpenChange={(o) => !o && onClose()}>
			<DialogContent key={card?.id ?? "none"}>
				<DialogHeader><DialogTitle>Remarks for {card?.student.name}</DialogTitle></DialogHeader>
				{detail.isLoading ? <Skeleton className="h-24 rounded-lg" /> : detail.isError ? <p className="text-sm text-destructive">Couldn&apos;t load the current remarks. Close and try again.</p> : (
					<div className="space-y-3">
						{canTeacher && <div className="space-y-1.5"><label htmlFor="rc-teacher" className="text-xs text-muted-foreground">Class teacher&apos;s remark</label><Textarea id="rc-teacher" maxLength={500} value={teacher} onChange={(e) => setTeacher(e.target.value)} /></div>}
						{canPrincipal && <div className="space-y-1.5"><label htmlFor="rc-principal" className="text-xs text-muted-foreground">Principal&apos;s remark</label><Textarea id="rc-principal" maxLength={500} value={principal} onChange={(e) => setPrincipal(e.target.value)} /></div>}
					</div>
				)}
				<DialogFooter><Button variant="outline" onClick={onClose}>Cancel</Button><Button onClick={submit} disabled={save.isPending || !detail.data || (!teacherChanged && !principalChanged)}>{save.isPending && <Loader2 className="size-4 animate-spin" />}Save</Button></DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
