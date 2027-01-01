import type { ReactNode } from "react";
import type { DeskOverview } from "@schoolos/contracts";
import { Button } from "@/components/ui/button";
import type { DeskFilters, TermOption } from "../lib/desk-model";

interface Props { options: DeskOverview["filterOptions"]; terms: TermOption[]; selectedTermId: string; filters: DeskFilters; onChange: (change: Partial<DeskFilters>) => void; onClear: () => void }

const selectClass = "h-9 w-full rounded-lg border border-input bg-background px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50";

/**
 * Filters the API supports: reporting period (term), branch, class, class teacher and (review holders only) reviewer. Terms come from the school's
 * sessions list; without it the Desk shows the term the API chose (the current one). Status and attention are the count buttons above.
 */
export function DeskFilterBar({ options, terms, selectedTermId, filters, onChange, onClear }: Props) {
	const any = !!(filters.branchId || filters.classId || filters.teacherId || filters.reviewerId || filters.status || filters.attention);
	return (
		<form aria-label="Queue filters" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4" onSubmit={e => e.preventDefault()}>
			{terms.length > 0 && (
				<Field label="Reporting period" id="desk-term">
					<select id="desk-term" className={selectClass} value={selectedTermId} onChange={e => onChange({ termId: e.target.value, classId: undefined, teacherId: undefined, reviewerId: undefined })}>
						{!terms.some(t => t.id === selectedTermId) && <option value={selectedTermId}>Current term</option>}
						{terms.map(t => <option key={t.id} value={t.id}>{t.label}</option>)}
					</select>
				</Field>
			)}
			{options.branches.length > 1 && (
				<Field label="Branch" id="desk-branch">
					<select id="desk-branch" className={selectClass} value={filters.branchId ?? ""} onChange={e => onChange({ branchId: e.target.value || undefined, classId: undefined })}>
						<option value="">All branches</option>
						{options.branches.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
					</select>
				</Field>
			)}
			<Field label="Class" id="desk-class">
				<select id="desk-class" className={selectClass} value={filters.classId ?? ""} onChange={e => onChange({ classId: e.target.value || undefined })}>
					<option value="">All classes</option>
					{options.classes.filter(c => !filters.branchId || c.branchId === filters.branchId).map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
				</select>
			</Field>
			{options.teachers.length > 0 && (
				<Field label="Class teacher" id="desk-teacher">
					<select id="desk-teacher" className={selectClass} value={filters.teacherId ?? ""} onChange={e => onChange({ teacherId: e.target.value || undefined })}>
						<option value="">All class teachers</option>
						{options.teachers.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
					</select>
				</Field>
			)}
			{options.reviewers && (
				<Field label="Reviewer" id="desk-reviewer" hint="Reviewers currently holding report cards in your view">
					<select id="desk-reviewer" className={selectClass} value={filters.reviewerId ?? ""} onChange={e => onChange({ reviewerId: e.target.value || undefined })}>
						<option value="">Any reviewer</option>
						{options.reviewers.map(r => <option key={r.userId} value={r.userId}>{r.name ?? "Unnamed reviewer"} ({r.count})</option>)}
					</select>
				</Field>
			)}
			{any && <div className="flex items-end"><Button type="button" variant="outline" onClick={onClear}>Clear filters</Button></div>}
		</form>
	);
}

function Field({ label, id, hint, children }: { label: string; id: string; hint?: string; children: ReactNode }) {
	return (
		<div className="space-y-1">
			<label htmlFor={id} className="text-xs font-medium text-muted-foreground">{label}</label>
			{children}
			{hint && <p className="text-xs text-muted-foreground">{hint}</p>}
		</div>
	);
}
