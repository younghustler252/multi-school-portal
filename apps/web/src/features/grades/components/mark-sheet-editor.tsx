"use client";

import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { getGradeColor } from "../constants/grade-colors";
import { useReopenSheet, useSaveScores, useSheet, useSheetTransition } from "../hooks/use-grade-sheets";
import {
	ACTION_LABEL, availableActions, buildScoreEntries, chunkEntries, gradesErrorText, progressText,
	reopenReasonProblem, SHEET_STATUS_LABEL, skipText, type CellEdit,
} from "../lib/sheet-rules";
import type { SheetAction } from "../types/sheet-contract.types";

const message = (e: unknown, fallback: string) => {
	const err = e as { code?: string; details?: unknown; message?: string };
	return gradesErrorText(err.code, err.details) ?? err.message ?? fallback;
};

export function MarkSheetEditor({ classSubjectId, readOnly, onBack }: { classSubjectId: string; readOnly: boolean; onBack: () => void }) {
	const query = useSheet(classSubjectId);
	const save = useSaveScores(classSubjectId);
	const move = useSheetTransition(classSubjectId);
	const reopen = useReopenSheet(classSubjectId);
	const [edits, setEdits] = useState<Record<string, CellEdit>>({});
	const [skipped, setSkipped] = useState<string[]>([]);
	const [reason, setReason] = useState<string | null>(null);

	const back = <Button variant="outline" size="sm" onClick={onBack}>Back to mark sheets</Button>;
	if (query.isLoading) return <div className="space-y-3">{back}<Skeleton className="h-64 rounded-xl" /></div>;
	if (!query.data) return <div className="space-y-3">{back}<p role="alert" className="text-sm text-destructive">{message(query.error, "Couldn't load this mark sheet.")}</p></div>;

	const sheet = query.data;
	const canEnter = !readOnly && sheet.can.enter;
	const dirty = buildScoreEntries(sheet, Object.values(edits));
	const hasChanges = dirty.entries.length > 0 || dirty.problems.length > 0;
	const busy = save.isPending || move.isPending || reopen.isPending;

	const cell = (studentId: string, position: number): CellEdit => {
		const saved = sheet.students.find((r) => r.student.id === studentId)?.scores.find((s) => s.position === position);
		return edits[`${studentId}:${position}`] ?? { studentId, position, raw: saved?.score == null ? "" : String(saved.score), absent: saved?.absent ?? false };
	};
	const change = (c: CellEdit) => setEdits((prev) => ({ ...prev, [`${c.studentId}:${c.position}`]: c }));

	async function onSave() {
		if (dirty.problems.length) return void toast.error(dirty.problems[0]);
		try {
			const notSaved: string[] = [];
			for (const entries of chunkEntries(dirty.entries)) {
				const res = await save.mutateAsync({ entries });
				notSaved.push(...res.skipped.map(skipText));
			}
			setEdits({});
			setSkipped(notSaved);
			if (notSaved.length) toast.error("Some scores were not saved");
			else toast.success("Scores saved");
		} catch (e) { toast.error(message(e, "Couldn't save scores")); }
	}

	async function onAction(action: SheetAction) {
		if (action === "reopen") return setReason("");
		try { await move.mutateAsync(action); toast.success(`${ACTION_LABEL[action]}: done`); }
		catch (e) { toast.error(message(e, "That step failed")); }
	}

	async function onReopen() {
		const problem = reopenReasonProblem(reason ?? "");
		if (problem) return void toast.error(problem);
		try { await reopen.mutateAsync({ reason: (reason ?? "").trim() }); setReason(null); toast.success("Sheet reopened"); }
		catch (e) { toast.error(message(e, "Couldn't reopen the sheet")); }
	}

	return (
		<div className="space-y-4">
			<div className="flex flex-wrap items-center justify-between gap-2">
				{back}
				<p className="text-sm text-muted-foreground">{SHEET_STATUS_LABEL[sheet.status]} · {progressText(sheet.summary)}</p>
			</div>
			<h2 className="text-lg font-medium">{sheet.class.name} · {sheet.subject.name}</h2>
			{sheet.history.reopenReason && sheet.status === "draft" && <p className="text-sm text-muted-foreground">Reopened: {sheet.history.reopenReason}</p>}
			{skipped.length > 0 && <ul role="alert" className="text-sm text-destructive">{skipped.map((s) => <li key={s}>{s}</li>)}</ul>}

			<div className="overflow-x-auto rounded-xl border border-border bg-card/60">
				<table className="w-full text-sm">
					<thead className="bg-muted/40 text-xs text-muted-foreground">
						<tr>
							<th className="px-4 py-3 text-left">Student</th>
							{sheet.parts.map((p) => <th key={p.position} className="px-2 py-3 text-left">{p.name} (/{p.maxScore})</th>)}
							<th className="px-2 py-3">Total</th><th className="px-2 py-3">Grade</th><th className="px-2 py-3">Position</th>
						</tr>
					</thead>
					<tbody>
						{sheet.students.map((row) => (
							<tr key={row.student.id} className="border-t border-border">
								<td className="px-4 py-2 font-medium">{row.student.name}</td>
								{sheet.parts.map((p) => {
									const c = cell(row.student.id, p.position);
									if (!canEnter) return <td key={p.position} className="px-2 py-2">{c.absent ? "Absent" : c.raw || "—"}</td>;
									return (
										<td key={p.position} className="px-2 py-2">
											<div className="flex items-center gap-2">
												<Input aria-label={`${p.name} for ${row.student.name}`} inputMode="decimal" className="h-8 w-20" value={c.absent ? "" : c.raw} disabled={c.absent || busy} onChange={(e) => change({ ...c, raw: e.target.value })} />
												<label className="flex items-center gap-1 text-xs text-muted-foreground">
													<input type="checkbox" aria-label={`${p.name} absent for ${row.student.name}`} checked={c.absent} disabled={busy} onChange={(e) => change({ ...c, raw: "", absent: e.target.checked })} />Abs
												</label>
											</div>
										</td>
									);
								})}
								<td className="px-2 py-2 text-center">{row.total ?? "—"}</td>
								<td className={`px-2 py-2 text-center font-semibold ${getGradeColor(row.grade)}`}>{row.grade ?? "—"}</td>
								<td className="px-2 py-2 text-center">{row.position ?? "—"}</td>
							</tr>
						))}
						{sheet.students.length === 0 && <tr><td colSpan={sheet.parts.length + 4} className="py-8 text-center text-muted-foreground">No students on this class list.</td></tr>}
					</tbody>
				</table>
			</div>

			{!readOnly && (
				<div className="flex flex-wrap justify-end gap-2">
					{hasChanges && <Button variant="outline" disabled={busy} onClick={() => setEdits({})}>Discard changes</Button>}
					{canEnter && <Button disabled={busy || !hasChanges} onClick={onSave}>{save.isPending ? "Saving…" : "Save scores"}</Button>}
					{availableActions(sheet.can).map((a) => <Button key={a} variant="outline" disabled={busy || hasChanges} onClick={() => onAction(a)}>{ACTION_LABEL[a]}</Button>)}
				</div>
			)}
			{reason !== null && (
				<div className="flex flex-wrap gap-2">
					<Input aria-label="Reason for reopening" className="max-w-md" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Why is this sheet being reopened?" />
					<Button disabled={busy} onClick={onReopen}>Confirm reopen</Button>
					<Button variant="ghost" onClick={() => setReason(null)}>Cancel</Button>
				</div>
			)}
		</div>
	);
}
