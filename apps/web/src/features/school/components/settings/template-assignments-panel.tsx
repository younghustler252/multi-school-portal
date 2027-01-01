"use client";

import { useState } from "react";
import { Loader2, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { useAccess } from "@/lib/use-access";
import { useClasses } from "@/features/classes/hooks/use-classes";
import { useSessions } from "@/features/school/hooks/use-sessions";
import { useRemoveTemplateAssignment, useSaveTemplateAssignment, useTemplateAssignments } from "@/features/report-cards/hooks/use-report-cards";
import { REPORT_CARD_TEMPLATE_LABELS } from "@/features/report-cards/constants/report-card-labels";
import type { ReportCardTemplate } from "../../types/school-settings.types";

const KEYS: ReportCardTemplate[] = ["classic", "modern", "minimal", "custom_letterhead"];
const field = "h-9 w-full rounded-md border border-border bg-background px-2 text-sm";

type Scope = "branch" | "level" | "class";
const SCOPE_LABEL: Record<Scope, string> = { branch: "Branch", level: "Level", class: "Class" };

/* Template assignments: a different template for a branch, level or class, for every term or one term. The school-wide choice above is the default. Reports already released keep the look they were released with. */
export function TemplateAssignmentsPanel() {
	const me = useAccess();
	const allowed = me.can("report_cards.templates.manage");
	const list = useTemplateAssignments(allowed);
	const classes = useClasses();
	const sessions = useSessions();
	const save = useSaveTemplateAssignment();
	const remove = useRemoveTemplateAssignment();
	const [scopeType, setScopeType] = useState<Scope>("class");
	const [scopeId, setScopeId] = useState("");
	const [termId, setTermId] = useState("");
	const [templateKey, setTemplateKey] = useState<ReportCardTemplate>("modern");
	if (!allowed) return null;

	// Empty when the school has one branch: then there is nothing to choose between.
	const branches = me.branchChoices("report_cards.templates.manage");
	const levels = [...new Set((classes.data ?? []).map((c) => c.level).filter((l): l is string => !!l))];
	const targets = scopeType === "class" ? (classes.data ?? []).map((c) => ({ id: c.id, name: c.name })) : scopeType === "level" ? levels.map((l) => ({ id: l, name: l })) : branches;
	const terms = (sessions.data ?? []).flatMap((s) => (s.terms ?? []).map((t) => ({ id: t.id, label: `${t.name} term, ${s.name}` })));
	const nameOf = (type: Scope, id: string) =>
		type === "level" ? id : type === "class" ? (classes.data ?? []).find((c) => c.id === id)?.name ?? "Unknown class" : branches.find((b) => b.id === id)?.name ?? "Unknown branch";
	const termOf = (id: string) => (id === "" ? "every term" : terms.find((t) => t.id === id)?.label ?? "one specific term");

	async function add() {
		if (!scopeId) return;
		try { await save.mutateAsync({ scopeType, scopeId, templateKey, ...(termId ? { termId } : {}) }); toast.success("Template assigned"); setScopeId(""); }
		catch (e) { toast.error((e as { message?: string }).message || "Couldn't assign the template"); }
	}

	return (
		<section aria-label="Template assignments" className="mt-8 space-y-4 rounded-lg border border-border p-4">
			<div>
				<h3 className="text-sm font-semibold">Different template for a branch, level or class</h3>
				<p className="text-xs text-muted-foreground">The most specific choice wins: class, then level, then branch, then the school default. Within the same one, a choice for a single term beats one for every term. Report cards already released keep the look they were released with.</p>
			</div>
			<div className="grid gap-3 sm:grid-cols-5">
				<div className="space-y-1.5"><Label htmlFor="ta-scope">Applies to</Label>
					<select id="ta-scope" className={field} value={scopeType} onChange={(e) => { setScopeType(e.target.value as Scope); setScopeId(""); }}>
						<option value="class">A class</option><option value="level">A level</option>{branches.length > 0 && <option value="branch">A branch</option>}
					</select></div>
				<div className="space-y-1.5"><Label htmlFor="ta-target">{SCOPE_LABEL[scopeType]}</Label>
					<select id="ta-target" className={field} value={scopeId} onChange={(e) => setScopeId(e.target.value)}>
						<option value="">Choose…</option>
						{targets.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
					</select></div>
				<div className="space-y-1.5"><Label htmlFor="ta-term">Term</Label>
					<select id="ta-term" className={field} value={termId} onChange={(e) => setTermId(e.target.value)}>
						<option value="">Every term</option>
						{terms.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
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
							<span>{SCOPE_LABEL[a.scopeType]} {nameOf(a.scopeType, a.scopeId)}: {REPORT_CARD_TEMPLATE_LABELS[a.templateKey as ReportCardTemplate] ?? a.templateKey} · {termOf(a.termId)}</span>
							<Button size="icon" variant="ghost" aria-label={`Remove assignment for ${nameOf(a.scopeType, a.scopeId)}, ${termOf(a.termId)}`} onClick={() => remove.mutate(a.id, { onError: () => toast.error("Couldn't remove the assignment") })}><Trash2 className="size-4" /></Button>
						</li>
					))}
				</ul>
			)}
		</section>
	);
}
