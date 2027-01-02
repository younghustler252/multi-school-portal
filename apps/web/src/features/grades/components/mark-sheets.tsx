"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useClasses } from "@/features/classes/hooks/use-classes";
import { useSheetList } from "../hooks/use-grade-sheets";
import { progressText, SHEET_STATUS_LABEL } from "../lib/sheet-rules";
import type { SheetStatus } from "../types/sheet-contract.types";
import { MarkSheetEditor } from "./mark-sheet-editor";

const field = "h-9 rounded-md border border-border bg-background px-2 text-sm";

/* Mark sheets for the current term. The server decides which sheets appear (scope) and what may be done with each (`can`). */
export function MarkSheets({ readOnly = false }: { readOnly?: boolean }) {
	const [classId, setClassId] = useState("");
	const [status, setStatus] = useState<SheetStatus | "">("");
	const [page, setPage] = useState(1);
	const [openId, setOpenId] = useState<string | null>(null);
	const classes = useClasses();
	const list = useSheetList({ page, limit: 20, classId: classId || undefined, status: status || undefined });

	if (openId) return <MarkSheetEditor key={openId} classSubjectId={openId} readOnly={readOnly} onBack={() => setOpenId(null)} />;

	const rows = list.data?.data ?? [];
	const pages = list.data?.meta?.totalPages ?? 1;

	return (
		<div className="space-y-4">
			<div className="flex flex-wrap gap-3">
				<select aria-label="Class" className={field} value={classId} onChange={(e) => { setClassId(e.target.value); setPage(1); }}>
					<option value="">All classes</option>
					{(classes.data ?? []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
				</select>
				<select aria-label="Status" className={field} value={status} onChange={(e) => { setStatus(e.target.value as SheetStatus | ""); setPage(1); }}>
					<option value="">Any status</option>
					{Object.entries(SHEET_STATUS_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
				</select>
			</div>
			{list.isLoading && <Skeleton className="h-64 rounded-xl" />}
			{list.isError && (
				<div role="alert" className="text-sm text-destructive">
					{(list.error as { message?: string }).message || "Couldn't load mark sheets."}{" "}
					<Button size="sm" variant="outline" onClick={() => list.refetch()}>Retry</Button>
				</div>
			)}
			{list.isSuccess && rows.length === 0 && <p className="text-sm text-muted-foreground">No mark sheets for the current term.</p>}
			<ul className="space-y-2">
				{rows.map((s) => (
					<li key={s.classSubjectId}>
						<button type="button" className="flex w-full flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card/60 p-4 text-left hover:bg-muted/40" onClick={() => setOpenId(s.classSubjectId)}>
							<span className="font-medium">{s.class.name} · {s.subject.name}</span>
							<span className="text-sm text-muted-foreground">{s.teacher.name} · {progressText(s)} · {SHEET_STATUS_LABEL[s.status]}</span>
						</button>
					</li>
				))}
			</ul>
			{pages > 1 && (
				<div className="flex items-center gap-3 text-sm">
					<Button size="sm" variant="outline" disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</Button>
					<span>Page {page} of {pages}</span>
					<Button size="sm" variant="outline" disabled={page >= pages} onClick={() => setPage(page + 1)}>Next</Button>
				</div>
			)}
		</div>
	);
}
