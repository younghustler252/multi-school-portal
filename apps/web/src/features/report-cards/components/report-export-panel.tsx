"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Download, Loader2, RotateCcw } from "lucide-react";
import { toast } from "sonner";
import type { ReportExportView } from "@schoolos/contracts";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { useAccess } from "@/lib/use-access";
import { useClasses } from "@/features/classes/hooks/use-classes";
import { useSessions } from "@/features/school/hooks/use-sessions";
import { useAuthStore } from "@/stores/auth.store";
import { reportExportApi } from "../services/report-export.api";

const EXPORT = "report_cards.export";
const field = "h-9 w-full rounded-md border border-border bg-background px-2 text-sm";
const STATE_LABEL: Record<ReportExportView["state"], string> = {
	queued: "Waiting to start", running: "Preparing", ready: "Ready", partial: "Ready, but some classes failed", failed: "Failed", expired: "Expired",
};
const CLASS_LABEL: Record<ReportExportView["classes"][number]["state"], string> = {
	queued: "Waiting", running: "Preparing", ready: "Done", failed: "Failed", skipped: "Skipped: nothing published",
};
const REASON_LABEL = { render_failed: "the PDF could not be made", class_too_large: "too many report cards for one PDF" } as const;
const MESSAGES: Record<string, string> = {
	REPORT_EXPORT_DISABLED: "Bulk export is not switched on yet.",
	REPORT_EXPORT_BUSY: "An export is already being prepared for your school. Try again when it has finished.",
	REPORT_EXPORT_TOO_MANY_CLASSES: "Too many classes for one export. Choose fewer.",
	REPORT_EXPORT_NOT_RETRYABLE: "The failed classes can't be retried any more. Start a new export.",
	REPORT_EXPORT_NOT_READY: "This download is no longer available. Start a new export.",
};
type Failure = { code?: string; message?: string };
const explain = (e: unknown) => { const f = e as Failure; return (f.code && MESSAGES[f.code]) || f.message || "Something went wrong"; };
const unwrap = <T,>(res: { success: boolean; data?: T }): T => { if (!res.success) throw res; return res.data as T; };

/* The last export is remembered per person in this browser, so closing the window or reloading does not lose it. Storage can be unavailable: then it is simply not remembered. */
const remembered = {
	read: (key: string) => { try { return window.localStorage.getItem(key); } catch { return null; } },
	write: (key: string, value: string | null) => { try { if (value) window.localStorage.setItem(key, value); else window.localStorage.removeItem(key); } catch { /* not remembered */ } },
};

/* BULK EXPORT (W5): one ZIP of per-class PDFs for chosen classes or the whole school. The API checks permission, scope and tenant on every call; this only decides what to show. */
export function ReportExportPanel({ navigate = (url: string) => window.location.assign(url) }: { navigate?: (url: string) => void }) {
	const me = useAccess();
	const userId = useAuthStore((s) => s.user?.id) ?? "anonymous";
	const key = `report-export:${userId}`;
	const client = useQueryClient();
	const sessions = useSessions();
	const classes = useClasses();
	const [exportId, setExportId] = useState<string | null>(() => (typeof window === "undefined" ? null : remembered.read(key)));
	const [pickedTerm, setTerm] = useState("");
	const [whole, setWhole] = useState(false);
	const [picked, setPicked] = useState<string[]>([]);

	const terms = (sessions.data ?? []).flatMap((s) => (s.terms ?? []).map((t) => ({ id: t.id, label: `${s.name} · ${t.name} term`, current: t.isCurrent })));
	const termId = pickedTerm || (terms.find((t) => t.current)?.id ?? "");
	const schoolWide = me.scopeOf(EXPORT) === "ALL";
	// A branch-scoped person is offered only their branches' classes. branchChoices is empty when the school has a single branch.
	const branches = me.scopeOf(EXPORT) === "BRANCH" ? me.branchChoices(EXPORT).map((b) => b.id) : [];
	const offered = (classes.data ?? []).filter((c) => branches.length === 0 || (!!c.branchId && branches.includes(c.branchId)));
	const all = schoolWide && whole;

	const status = useQuery({
		queryKey: ["report-card-export", exportId],
		queryFn: async () => unwrap(await reportExportApi.status(exportId!)),
		enabled: !!exportId,
		retry: false,
		refetchInterval: (q) => (q.state.data && (q.state.data.state === "queued" || q.state.data.state === "running") ? 3000 : false),
	});
	const show = (id: string | null) => { remembered.write(key, id); setExportId(id); };
	const put = (view: ReportExportView) => client.setQueryData(["report-card-export", view.id], view);

	const create = useMutation({
		mutationFn: async () => unwrap(await reportExportApi.create({ ...(termId ? { termId } : {}), ...(all ? { all: true as const } : { classIds: picked }) })),
		onSuccess: (view) => { put(view); show(view.id); },
		onError: (e) => toast.error(explain(e)),
	});
	const retry = useMutation({
		mutationFn: async () => unwrap(await reportExportApi.retry(exportId!)),
		onSuccess: put,
		onError: (e) => toast.error(explain(e)),
	});
	const download = useMutation({
		mutationFn: async () => unwrap(await reportExportApi.download(exportId!)),
		onSuccess: (d) => navigate(d.url),
		onError: (e) => toast.error(explain(e)),
	});

	if (!me.can(EXPORT)) return null;

	if (exportId) {
		const v = status.data;
		const finished = v?.classes.filter((c) => c.state !== "queued" && c.state !== "running").length ?? 0;
		const busy = v?.state === "queued" || v?.state === "running";
		const anyFile = v?.classes.some((c) => c.state === "ready");
		return (
			<section aria-label="Export progress" className="space-y-3 text-sm">
				{status.isError && <p role="alert">{explain(status.error)}</p>}
				{!v && status.isLoading && <p className="text-muted-foreground">Loading…</p>}
				{v && (
					<>
						<p className="font-medium" role="status">{STATE_LABEL[v.state]} ({finished} of {v.classes.length} classes)</p>
						{v.state === "partial" && <p className="text-muted-foreground">The ZIP is incomplete: it does not include the failed classes.</p>}
						{v.state === "ready" && !anyFile && <p className="text-muted-foreground">No class had published report cards, so the ZIP holds only the list of classes.</p>}
						<ul className="max-h-60 divide-y divide-border overflow-y-auto">
							{v.classes.map((c) => (
								<li key={c.classId} className="flex justify-between gap-3 py-1.5">
									<span>{c.className}</span>
									<span className="text-right text-muted-foreground">{CLASS_LABEL[c.state]}{c.reason ? `: ${REASON_LABEL[c.reason]}` : c.state === "ready" ? ` (${c.cardCount})` : ""}</span>
								</li>
							))}
						</ul>
					</>
				)}
				<div className="flex flex-wrap gap-2">
					{(v?.state === "ready" || v?.state === "partial") && (
						<Button size="sm" onClick={() => download.mutate()} disabled={download.isPending}><Download className="size-4" />{v.state === "partial" ? "Download partial ZIP" : "Download ZIP"}</Button>
					)}
					{(v?.state === "partial" || v?.state === "failed") && v.classes.some((c) => c.state === "failed") && (
						<Button size="sm" variant="outline" onClick={() => retry.mutate()} disabled={retry.isPending}><RotateCcw className="size-4" />Retry failed classes</Button>
					)}
					{!busy && <Button size="sm" variant="ghost" onClick={() => show(null)}>New export</Button>}
				</div>
			</section>
		);
	}

	return (
		<form aria-label="New export" className="space-y-3 text-sm" onSubmit={(e) => { e.preventDefault(); create.mutate(); }}>
			<div className="space-y-1.5"><Label htmlFor="ex-term">Term</Label>
				<select id="ex-term" className={field} value={termId} onChange={(e) => setTerm(e.target.value)}>
					{/* Listing terms needs sessions.view. Without it the API still exports the current term. */}
					<option value="">Current term</option>
					{terms.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
				</select></div>
			{schoolWide && (
				<label className="flex items-center gap-2"><input type="checkbox" checked={whole} onChange={(e) => setWhole(e.target.checked)} />Whole school</label>
			)}
			{!all && (
				<fieldset className="space-y-1.5">
					<legend className="font-medium">Classes</legend>
					{offered.length > 0 && (
						<Button type="button" size="sm" variant="ghost" onClick={() => setPicked(picked.length === offered.length ? [] : offered.map((c) => c.id))}>
							{picked.length === offered.length ? "Clear all" : "Select all"}
						</Button>
					)}
					<div className="max-h-52 space-y-1 overflow-y-auto">
						{offered.map((c) => (
							<label key={c.id} className="flex items-center gap-2">
								<input type="checkbox" checked={picked.includes(c.id)} onChange={(e) => setPicked(e.target.checked ? [...picked, c.id] : picked.filter((x) => x !== c.id))} />
								{c.name}
							</label>
						))}
						{!classes.isLoading && offered.length === 0 && <p className="text-muted-foreground">No classes available to you.</p>}
					</div>
				</fieldset>
			)}
			<Button type="submit" size="sm" disabled={(!all && picked.length === 0) || create.isPending}>
				{create.isPending && <Loader2 className="size-4 animate-spin" />}Create export
			</Button>
		</form>
	);
}
