"use client";

import { useState } from "react";
import { Loader2, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { useAccess } from "@/lib/use-access";
import { useClasses } from "@/features/classes/hooks/use-classes";
import { useRemoveTemplateAssignment, useSaveTemplateAssignment, useTemplateAssignments } from "@/features/report-cards/hooks/use-report-cards";
import { REPORT_CARD_TEMPLATE_LABELS } from "@/features/report-cards/constants/report-card-labels";
import type { ReportCardTemplate } from "../../types/school-settings.types";

const KEYS: ReportCardTemplate[] = ["classic", "modern", "minimal", "custom_letterhead"];
const field = "h-9 w-full rounded-md border border-border bg-background px-2 text-sm";

/* Template assignments: a different template for one level or one class. The school-wide choice above is the default. Reports already released keep the look they were released with. */
export function TemplateAssignmentsPanel() {
	const me = useAccess();
	const allowed = me.can("report_cards.templates.manage");
	const list = useTemplateAssignments(allowed);
	const classes = useClasses();
	const save = useSaveTemplateAssignment();
	const remove = useRemoveTemplateAssignment();
	const [scopeType, setScopeType] = useState<"class" | "level">("class");
	const [scopeId, setScopeId] = useState("");
	const [templateKey, setTemplateKey] = useState<ReportCardTemplate>("modern");
	if (!allowed) return null;

	const levels = [...new Set((classes.data ?? []).map((c) => c.level).filter((l): l is string => !!l))];
	const nameOf = (type: string, id: string) => type === "class" ? (classes.data ?? []).find((c) => c.id === id)?.name ?? "Unknown class" : type === "level" ? id : "Branch";

	async function add() {
		if (!scopeId) return;
		try { await save.mutateAsync({ scopeType, scopeId, templateKey }); toast.success("Template assigned"); setScopeId(""); }
		catch (e) { toast.error((e as { message?: string }).message || "Couldn't assign the template"); }
	}

	return (
		<section aria-label="Template assignments" className="mt-8 space-y-4 rounded-lg border border-border p-4">
			<div>
				<h3 className="text-sm font-semibold">Different template for a level or class</h3>
				<p className="text-xs text-muted-foreground">The most specific choice wins: class, then level, then the school default. Report cards already released keep the look they were released with.</p>
			</div>
			<div className="grid gap-3 sm:grid-cols-4">
				<div className="space-y-1.5"><Label htmlFor="ta-scope">Applies to</Label>
					<select id="ta-scope" className={field} value={scopeType} onChange={(e) => { setScopeType(e.target.value as "class" | "level"); setScopeId(""); }}>
						<option value="class">A class</option><option value="level">A level</option>
					</select></div>
				<div className="space-y-1.5"><Label htmlFor="ta-target">{scopeType === "class" ? "Class" : "Level"}</Label>
					<select id="ta-target" className={field} value={scopeId} onChange={(e) => setScopeId(e.target.value)}>
						<option value="">Choose…</option>
						{scopeType === "class" ? (classes.data ?? []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>) : levels.map((l) => <option key={l} value={l}>{l}</option>)}
					</select></div>
				<div className="space-y-1.5"><Label htmlFor="ta-template">Template</Label>
					<select id="ta-template" className={field} value={templateKey} onChange={(e) => setTemplateKey(e.target.value as ReportCardTemplate)}>
						{KEYS.map((k) => <option key={k} value={k}>{REPORT_CARD_TEMPLATE_LABELS[k]}</option>)}
					</select></div>
				<div className="flex items-end"><Button size="sm" onClick={add} disabled={!scopeId || save.isPending}>{save.isPending && <Loader2 className="size-4 animate-spin" />}Assign</Button></div>
			</div>
			{list.isLoading ? <p className="text-sm text-muted-foreground">Loading…</p> : (list.data ?? []).length === 0 ? <p className="text-sm text-muted-foreground">No assignments. Every class uses the school default.</p> : (
				<ul className="divide-y divide-border text-sm">
					{(list.data ?? []).map((a) => (
						<li key={a.id} className="flex items-center justify-between py-2">
							<span>{a.scopeType === "class" ? "Class" : a.scopeType === "level" ? "Level" : "Branch"} {nameOf(a.scopeType, a.scopeId)}: {REPORT_CARD_TEMPLATE_LABELS[a.templateKey as ReportCardTemplate] ?? a.templateKey}{a.termId ? " (one term)" : ""}</span>
							<Button size="icon" variant="ghost" aria-label={`Remove assignment for ${nameOf(a.scopeType, a.scopeId)}`} onClick={() => remove.mutate(a.id, { onError: () => toast.error("Couldn't remove the assignment") })}><Trash2 className="size-4" /></Button>
						</li>
					))}
				</ul>
			)}
		</section>
	);
}
