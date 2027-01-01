import type { DeskQueueRow } from "@schoolos/contracts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ATTENTION_LABELS, STAGE_LABELS, elapsedLabel, lastPageOf, pageState } from "../lib/desk-model";
import type { DeskPaginationMeta } from "@schoolos/contracts";
import { DeskEmpty } from "./desk-states";

interface Props {
	rows: DeskQueueRow[]; meta: DeskPaginationMeta; now: Date; onPage: (page: number) => void; onClear: () => void; filtered: boolean;
	/** Space for per-row controls (slice 2). */
	renderActions?: (row: DeskQueueRow) => React.ReactNode;
}

/** The server's page of rows. One markup for every width: rows are cards on a phone and a grid on a wide screen. */
export function DeskQueue({ rows, meta, now, onPage, onClear, filtered, renderActions }: Props) {
	const state = pageState(meta, rows.length);
	if (state === "empty") {
		return <DeskEmpty title={filtered ? "No report cards match these filters" : "No report cards to show"} hint={filtered ? "Try removing a filter." : "Nothing in your view for this term yet."}
			action={filtered ? <Button variant="outline" onClick={onClear}>Clear filters</Button> : undefined} />;
	}
	if (state === "out_of_range") {
		const last = lastPageOf(meta);
		return <DeskEmpty title={`There is no page ${meta.page}`} hint={`${meta.total} report card${meta.total === 1 ? "" : "s"} match; the last page is ${last}.`}
			action={<Button variant="outline" onClick={() => onPage(last)}>Go to page {last}</Button>} />;
	}
	return (
		<div className="space-y-3">
			<ul aria-label="Report card queue" className="divide-y divide-border rounded-xl border border-border">
				{rows.map(row => {
					const submitted = elapsedLabel(row.revision?.submittedAt, now);
					return (
						<li key={row.key} className="grid gap-2 p-4 md:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,2fr)_auto] md:items-center">
							<div className="min-w-0">
								<p className="truncate font-medium">{row.student.name}</p>
								<p className="truncate text-xs text-muted-foreground">{row.student.admissionNumber ?? "No admission number"}{row.class ? `, ${row.class.name}` : ""}</p>
							</div>
							<div className="flex flex-wrap items-center gap-2">
								<Badge variant={row.stage === "published" ? "default" : "outline"}>{STAGE_LABELS[row.stage]}</Badge>
								{row.readyForPublication && <Badge variant="secondary">Ready for publication</Badge>}
								{row.revision && <span className="text-xs text-muted-foreground">Revision {row.revision.number}</span>}
							</div>
							<div className="min-w-0 text-xs text-muted-foreground">
								{row.attention.length > 0 && <p>{row.attention.map(a => ATTENTION_LABELS[a]).join(", ")}</p>}
								{row.missingSubjects > 0 && <p>{row.missingSubjects} required subject{row.missingSubjects === 1 ? "" : "s"} missing</p>}
								{row.reviewer && <p>Reviewer: {row.reviewer.name ?? "Unnamed reviewer"}</p>}
								{row.hasReleased && row.stage !== "published" && <p>Families still see the released version</p>}
								{submitted && <p>Submitted {submitted}</p>}
							</div>
							<div className="flex flex-wrap gap-2">{renderActions?.(row)}</div>
						</li>
					);
				})}
			</ul>
			<nav aria-label="Queue pages" className="flex items-center justify-between gap-3">
				<p className="text-sm text-muted-foreground" aria-live="polite">Page {meta.page} of {Math.max(1, meta.totalPages)}, {meta.total} in total</p>
				<div className="flex gap-2">
					<Button variant="outline" disabled={!meta.hasPrev} onClick={() => onPage(meta.page - 1)}>Previous</Button>
					<Button variant="outline" disabled={!meta.hasNext} onClick={() => onPage(meta.page + 1)}>Next</Button>
				</div>
			</nav>
		</div>
	);
}
