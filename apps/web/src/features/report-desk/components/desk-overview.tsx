import type { DeskOverview, DeskStatus, DeskAttention } from "@schoolos/contracts";
import { ATTENTION_LABELS, STAGE_LABELS, STAGE_ORDER } from "../lib/desk-model";

interface Props {
	overview: DeskOverview;
	activeStatus?: DeskStatus;
	activeAttention?: DeskAttention;
	onStatus: (status: DeskStatus | undefined) => void;
	onAttention: (attention: DeskAttention | undefined) => void;
}

/** The server's counts, as buttons that set the queue filters. Nothing is recomputed here: totals, stages and indicators all come from the overview. */
export function DeskOverviewCounts({ overview, activeStatus, activeAttention, onStatus, onAttention }: Props) {
	const { counts, term } = overview;
	return (
		<section aria-label="Report card overview" className="space-y-4">
			<p className="text-sm text-muted-foreground">{term.session}, {term.name}. {counts.total} report card{counts.total === 1 ? "" : "s"} in your view.</p>
			<ul className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-8" aria-label="Report cards by stage">
				<li>
					<CountButton label="All" value={counts.total} active={!activeStatus} onClick={() => onStatus(undefined)} />
				</li>
				{STAGE_ORDER.map(stage => (
					<li key={stage}>
						<CountButton label={STAGE_LABELS[stage]} value={counts.byStage[stage]} active={activeStatus === stage} onClick={() => onStatus(activeStatus === stage ? undefined : stage)} />
					</li>
				))}
				<li>
					<CountButton label="Ready for publication" value={counts.readyForPublication} active={activeStatus === "ready_for_publication"}
						onClick={() => onStatus(activeStatus === "ready_for_publication" ? undefined : "ready_for_publication")} />
				</li>
			</ul>
			<div>
				<h2 className="text-sm font-medium">Needs attention</h2>
				<ul className="mt-2 flex flex-wrap gap-2" aria-label="Attention indicators">
					{(Object.keys(ATTENTION_LABELS) as DeskAttention[]).map(key => (
						<li key={key}>
							<button type="button" aria-pressed={activeAttention === key} onClick={() => onAttention(activeAttention === key ? undefined : key)}
								className={`rounded-full border px-3 py-1 text-xs transition-colors hover:bg-muted ${activeAttention === key ? "border-primary bg-primary/10" : "border-border"}`}>
								{ATTENTION_LABELS[key]} <span className="font-semibold">{counts.attention[key]}</span>
							</button>
						</li>
					))}
				</ul>
			</div>
		</section>
	);
}

function CountButton({ label, value, active, onClick }: { label: string; value: number; active: boolean; onClick: () => void }) {
	return (
		<button type="button" aria-pressed={active} onClick={onClick}
			className={`w-full rounded-xl border p-3 text-left transition-colors hover:bg-muted ${active ? "border-primary bg-primary/10" : "border-border bg-card/80"}`}>
			<span className="block text-xs text-muted-foreground">{label}</span>
			<span className="mt-1 block text-xl font-semibold tracking-tight">{value}</span>
		</button>
	);
}
