"use client";

import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { FeatureGate } from "@/components/feedback/feature-gate";
import { SettingsSection } from "@/features/school/components/settings/settings-section";
import { useAccess } from "@/lib/use-access";
import { useGradeScales, useRemoveScale, useSaveScale } from "../hooks/use-grade-sheets";
import { gradesErrorText } from "../lib/sheet-rules";
import type { GradeLevel, ScaleBandInput, ScaleLevel } from "../types/sheet-contract.types";

const LEVELS: Record<GradeLevel, string> = { default: "Whole school (default)", primary: "Primary", jss: "Junior secondary", ss: "Senior secondary" };

type Row = { minScore: string; grade: string; remark: string; isPass: boolean };
const WAEC: Row[] = [["75", "A1", "Excellent"], ["70", "B2", "Very Good"], ["65", "B3", "Good"], ["60", "C4", "Credit"], ["55", "C5", "Credit"], ["50", "C6", "Credit"], ["45", "D7", "Pass"], ["40", "E8", "Pass"], ["0", "F9", "Fail"]]
	.map(([minScore, grade, remark]) => ({ minScore, grade, remark, isPass: grade !== "F9" }));

const errorText = (e: unknown) => {
	const err = e as { code?: string; details?: unknown; message?: string };
	return gradesErrorText(err.code, err.details) ?? err.message ?? "Couldn't save the grading scale";
};

function ScaleEditor({ level, current, canEdit }: { level: GradeLevel; current: ScaleLevel | undefined; canEdit: boolean }) {
	const save = useSaveScale();
	const remove = useRemoveScale();
	const [rows, setRows] = useState<Row[]>(() => current?.scale?.bands.map((b) => ({ minScore: String(b.minScore), grade: b.grade, remark: b.remark, isPass: b.isPass })) ?? WAEC);
	const set = (i: number, patch: Partial<Row>) => setRows(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));

	async function onSave() {
		if (rows.some((r) => r.minScore.trim() === "" || !r.grade.trim())) return void toast.error("Every band needs a lowest score and a grade");
		const bands: ScaleBandInput[] = rows.map((r) => ({ minScore: Number(r.minScore), grade: r.grade.trim(), remark: r.remark.trim(), isPass: r.isPass }));
		try { await save.mutateAsync({ level, dto: { bands } }); toast.success("Grading scale saved"); }
		catch (e) { toast.error(errorText(e)); }
	}
	async function onRemove() {
		if (level === "default") return;
		try { await remove.mutateAsync(level); toast.success("This level now uses the default scale"); }
		catch (e) { toast.error(errorText(e)); }
	}

	return (
		<div className="space-y-3">
			{level !== "default" && current?.usesDefault && <p className="text-xs text-muted-foreground">This level uses the default scale.</p>}
			<table className="w-full text-sm">
				<thead className="text-xs text-muted-foreground"><tr><th className="text-left">From score</th><th className="text-left">Grade</th><th className="text-left">Remark</th><th>Pass</th><th /></tr></thead>
				<tbody>
					{rows.map((r, i) => (
						<tr key={i}>
							<td className="py-1 pr-2"><Input aria-label={`Lowest score, band ${i + 1}`} type="number" className="h-8 w-24" value={r.minScore} disabled={!canEdit} onChange={(e) => set(i, { minScore: e.target.value })} /></td>
							<td className="pr-2"><Input aria-label={`Grade, band ${i + 1}`} className="h-8 w-20" maxLength={10} value={r.grade} disabled={!canEdit} onChange={(e) => set(i, { grade: e.target.value })} /></td>
							<td className="pr-2"><Input aria-label={`Remark, band ${i + 1}`} className="h-8" maxLength={40} value={r.remark} disabled={!canEdit} onChange={(e) => set(i, { remark: e.target.value })} /></td>
							<td className="text-center"><input aria-label={`Pass, band ${i + 1}`} type="checkbox" checked={r.isPass} disabled={!canEdit} onChange={(e) => set(i, { isPass: e.target.checked })} /></td>
							<td>{canEdit && <Button size="sm" variant="ghost" onClick={() => setRows(rows.filter((_, j) => j !== i))}>Remove</Button>}</td>
						</tr>
					))}
				</tbody>
			</table>
			{canEdit && (
				<div className="flex flex-wrap gap-2">
					<Button size="sm" variant="outline" onClick={() => setRows([...rows, { minScore: "", grade: "", remark: "", isPass: true }])}>Add band</Button>
					<Button size="sm" variant="outline" onClick={() => setRows(WAEC)}>Reset to WAEC</Button>
					{level !== "default" && current && !current.usesDefault && <Button size="sm" variant="outline" onClick={onRemove}>Use the default</Button>}
					<Button size="sm" onClick={onSave} disabled={save.isPending || rows.length === 0}>{save.isPending ? "Saving…" : "Save changes"}</Button>
				</div>
			)}
		</div>
	);
}

export function GradingConfigTab() {
	const me = useAccess();
	const scales = useGradeScales();
	const [level, setLevel] = useState<GradeLevel>("default");
	const current = scales.data?.levels.find((l) => l.level === level);

	return (
		<SettingsSection title="Grading scale" description="Score bands, grades and remarks. Changing a scale requires the custom grading plan feature.">
			<FeatureGate feature="grading.custom" featureName="Custom grading">
				<select aria-label="Level" className="mb-3 h-9 rounded-md border border-border bg-background px-2 text-sm" value={level} onChange={(e) => setLevel(e.target.value as GradeLevel)}>
					{Object.entries(LEVELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
				</select>
				{scales.isLoading ? <Skeleton className="h-64 rounded-lg" />
					: scales.isError ? <p role="alert" className="text-sm text-destructive">{errorText(scales.error)}</p>
					: <ScaleEditor key={`${level}:${current?.scale?.id ?? "none"}`} level={level} current={current} canEdit={me.can("grades.config")} />}
			</FeatureGate>
		</SettingsSection>
	);
}
