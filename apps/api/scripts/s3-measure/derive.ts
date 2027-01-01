import { readFileSync, writeFileSync } from "node:fs";
import { IMAGE_MODES } from "./config";
import type { Summary } from "./stats";

export interface DeriveInputs {
	/** PD-5 workload inputs, supplied by the owner. No defaults. */
	activeSchools: number;
	liveSlots: number;
	queuedCapCandidates: number[];
	maxClassCardsPd5: number;
	workerMemoryLimitMb: number;
	renderTimeoutMs: number;
	baselineP95Ms: Record<string, number>;
}

export type CellSummary = Record<string, Summary | null>;
export interface RunSummary { cells: Record<string, CellSummary>; failures?: Record<string, number>; limitations?: Array<{ id: string; text: string }> }

/** Which number sized a cell. value null: the tail is wide and there is no soak data for that size, so nothing may be assumed. */
export interface TailChoice { cell: string; metric: "renderMs" | "e2eMs"; warmP50: number; warmP95: number; value: number | null; source: "warm p95" | "soak p99" | "unresolved" }

export interface DeriveOutput {
	banner: string;
	limitations: Array<{ id: string; text: string }>;
	limitationsWarning: string | null;
	measured: Record<string, { cards: number; jobP95Ms: number | null; e2eP95Ms: number | null; renderP95Ms: number | null; rssPeakMb: number | null }>;
	assumptions: DeriveInputs;
	tailRule: TailChoice[];
	proposalInputs: {
		multiplierK: { perCell: Record<string, number>; max: number | null; note: string };
		perJobSizingMs: Record<string, number>;
		maxCardsCandidate: { value: number | null; pd5Cap: number; rule: string; bySize: Record<string, string[]> };
		waitModel: Array<{ queuedCap: number; worstCaseWaitMinutes: number }>;
		queuedTtlFloorMinutes: number | null;
	};
}

export const BANNER = "PROPOSAL INPUTS ONLY. Nothing in this output is an approved limit and none of it is a production default. Measured facts, assumptions and proposed values are listed separately.";
const MEMORY_SAFETY = 1.25;
const WIDE_TAIL = 1.5;

const cardsOf = (cell: string) => Number(/^(\d+)c/.exec(cell)?.[1] ?? NaN);

/*
| cell keys look like "60c-branding_photos|warm" (cards, image mode, browser state). Warm cells feed the multiplier and wait model. When a warm
| cell's p95 / p50 exceeds 1.5, the soak p99 of the SAME size and image mode is used instead; without it the cell is unresolved and every
| figure that would depend on it is withheld. Cold cells are reported but not used for sizing.
*/
export function derive(run: RunSummary, inputs: DeriveInputs): DeriveOutput {
	const measured: DeriveOutput["measured"] = {};
	const tailRule: TailChoice[] = [];
	const k: Record<string, number> = {};
	const sizing: Record<string, number> = {};
	const unresolved = new Set<"renderMs" | "e2eMs">();

	const choose = (cell: string, metric: "renderMs" | "e2eMs"): TailChoice | null => {
		const warm = run.cells[cell]?.[metric];
		if (!warm) return null;
		const base = { cell, metric, warmP50: warm.p50, warmP95: warm.p95 };
		if (!(warm.p95 > warm.p50 * WIDE_TAIL)) return { ...base, value: warm.p95, source: "warm p95" };
		const soak = run.cells[cell.replace(/\|warm$/, "|soak")]?.[metric];
		return soak ? { ...base, value: soak.p99, source: "soak p99" } : { ...base, value: null, source: "unresolved" };
	};

	for (const [cell, m] of Object.entries(run.cells)) {
		measured[cell] = { cards: cardsOf(cell), jobP95Ms: m.jobMs?.p95 ?? null, e2eP95Ms: m.e2eMs?.p95 ?? null, renderP95Ms: m.renderMs?.p95 ?? null, rssPeakMb: m.rssPeakMb?.max ?? null };
		if (!cell.endsWith("|warm")) continue;
		const render = choose(cell, "renderMs"), e2e = choose(cell, "e2eMs");
		for (const c of [render, e2e]) if (c) { tailRule.push(c); if (c.value === null) unresolved.add(c.metric); }
		const base = inputs.baselineP95Ms[String(cardsOf(cell))];
		if (render?.value != null && base) k[cell] = render.value / base;
		if (e2e?.value != null) sizing[cell] = e2e.value;
	}
	const kMax = !unresolved.has("renderMs") && Object.keys(k).length ? Math.ceil(Math.max(...Object.values(k)) * 10) / 10 : null;

	// The candidate is judged by the worst image mode at each size, smallest size first, and stops at the first size that does not pass.
	const failed = (cell: string) => (run.failures?.[cell] ?? 0) > 0;
	const sizes = [...new Set([...Object.keys(run.cells), ...Object.keys(run.failures ?? {})].filter(c => /\|(warm|soak)$/.test(c)).map(cardsOf))].sort((a, b) => a - b);
	const pd5Cap = Math.floor(inputs.maxClassCardsPd5 * 1.25);
	const bySize: Record<string, string[]> = {};
	let candidate: number | null = null, blocked = false;
	for (const cards of sizes) {
		const why: string[] = [];
		for (const mode of IMAGE_MODES) {
			const warm = `${cards}c-${mode}|warm`, soak = `${cards}c-${mode}|soak`;
			const render = choose(warm, "renderMs");
			const rss = Math.max(run.cells[warm]?.rssPeakMb?.max ?? NaN, run.cells[soak]?.rssPeakMb?.max ?? run.cells[warm]?.rssPeakMb?.max ?? NaN);
			if (!render || !Number.isFinite(rss)) why.push(`${mode}: not measured`);
			else if (render.value === null) why.push(`${mode}: wide tail and no soak data`);
			else if (rss * MEMORY_SAFETY > inputs.workerMemoryLimitMb) why.push(`${mode}: memory`);
			else if (render.value > inputs.renderTimeoutMs * 0.5) why.push(`${mode}: render time`);
			if (failed(warm) || failed(soak)) why.push(`${mode}: failed runs`);
		}
		if (cards > pd5Cap) why.push("above the PD-5 cap");
		bySize[String(cards)] = why;
		if (why.length) blocked = true; else if (!blocked) candidate = cards;
	}

	const complete = !unresolved.has("e2eMs") && Object.keys(sizing).length > 0;
	const slowest = complete ? Math.max(...Object.values(sizing)) : null;
	const waitModel = slowest === null ? [] : inputs.queuedCapCandidates.map(q => ({ queuedCap: q, worstCaseWaitMinutes: (q * inputs.activeSchools * slowest) / inputs.liveSlots / 60000 }));

	return {
		banner: BANNER,
		limitations: run.limitations ?? [],
		limitationsWarning: run.limitations?.length ? null : "summary.json carries no parity limitations; it was not produced by a hardened harness. Do not treat these figures as production-parity.",
		measured,
		assumptions: inputs,
		tailRule,
		proposalInputs: {
			multiplierK: { perCell: k, max: kMax, note: unresolved.has("renderMs") ? "withheld: a cell has p95/p50 above 1.5 and no soak data; analyse by hand" : "k = staging sizing render time (warm p95, or soak p99 for a wide tail) / sandbox baseline p95 at the same card count, maximum across cells, rounded up to 0.1" },
			perJobSizingMs: sizing,
			maxCardsCandidate: { value: candidate, pd5Cap, bySize, rule: `largest measured size where it and every smaller measured size pass in all image modes (${IMAGE_MODES.join(", ")}): peak RSS x ${MEMORY_SAFETY} <= worker memory limit, render time <= 50% of the render timeout, no failed runs, and size <= floor(PD-5 max class x 1.25)` },
			waitModel,
			queuedTtlFloorMinutes: slowest === null ? null : Math.max(...waitModel.map(w => w.worstCaseWaitMinutes), 0),
		},
	};
}

export function validateInputs(raw: unknown): DeriveInputs {
	const i = raw as Partial<DeriveInputs>;
	const bad: string[] = [];
	const pos = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v > 0;
	for (const key of ["activeSchools", "liveSlots", "maxClassCardsPd5", "workerMemoryLimitMb", "renderTimeoutMs"] as const) if (!pos(i?.[key])) bad.push(`${key} is required (owner-supplied PD-5/topology input, no default)`);
	if (!Array.isArray(i?.queuedCapCandidates) || !i.queuedCapCandidates.length || !i.queuedCapCandidates.every(pos)) bad.push("queuedCapCandidates must be a non-empty list of positive numbers");
	if (!i?.baselineP95Ms || typeof i.baselineP95Ms !== "object") bad.push("baselineP95Ms (sandbox render p95 by card count) is required");
	if (bad.length) throw new Error(`derive refused:\n- ${bad.join("\n- ")}`);
	return i as DeriveInputs;
}

if (require.main === module) {
	const [summaryPath, inputsPath, outPath] = process.argv.slice(2);
	if (!summaryPath || !inputsPath) { console.error("usage: derive <summary.json> <inputs.json> [out.json]"); process.exit(2); }
	try {
		const out = derive(JSON.parse(readFileSync(summaryPath, "utf8")), validateInputs(JSON.parse(readFileSync(inputsPath, "utf8"))));
		const text = JSON.stringify(out, null, 2);
		if (outPath) writeFileSync(outPath, text); else console.log(text);
	} catch (e) { console.error(e instanceof Error ? e.message : e); process.exit(2); }
}
