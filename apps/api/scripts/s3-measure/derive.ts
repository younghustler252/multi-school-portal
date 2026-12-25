import { readFileSync, writeFileSync } from "node:fs";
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
export interface RunSummary { cells: Record<string, CellSummary> }

export interface DeriveOutput {
	banner: string;
	measured: Record<string, { cards: number; jobP95Ms: number | null; e2eP95Ms: number | null; renderP95Ms: number | null; rssPeakMb: number | null }>;
	assumptions: DeriveInputs;
	proposalInputs: {
		multiplierK: { perCell: Record<string, number>; max: number | null; note: string };
		perJobP95Ms: Record<string, number>;
		maxCardsCandidate: { value: number | null; rule: string };
		waitModel: Array<{ queuedCap: number; worstCaseWaitMinutes: number }>;
		queuedTtlFloorMinutes: number | null;
	};
}

export const BANNER = "PROPOSAL INPUTS ONLY. Nothing in this output is an approved limit and none of it is a production default. Measured facts, assumptions and proposed values are listed separately.";
const MEMORY_SAFETY = 1.25;

const cardsOf = (cell: string) => Number(/^(\d+)c/.exec(cell)?.[1] ?? NaN);

/*
| cell keys look like "60c-branding_photos|warm" (cards, image mode, browser state). Only warm cells feed the multiplier and wait model (steady state);
| cold cells are reported separately by the summary and are not used for sizing.
*/
export function derive(run: RunSummary, inputs: DeriveInputs): DeriveOutput {
	const measured: DeriveOutput["measured"] = {};
	const k: Record<string, number> = {};
	const jobP95: Record<string, number> = {};
	for (const [cell, m] of Object.entries(run.cells)) {
		measured[cell] = { cards: cardsOf(cell), jobP95Ms: m.jobMs?.p95 ?? null, e2eP95Ms: m.e2eMs?.p95 ?? null, renderP95Ms: m.renderMs?.p95 ?? null, rssPeakMb: m.rssPeakMb?.max ?? null };
		if (!cell.endsWith("|warm")) continue;
		const base = inputs.baselineP95Ms[String(cardsOf(cell))];
		if (m.renderMs && base) k[cell] = m.renderMs.p95 / base;
		if (m.e2eMs) jobP95[cell] = m.e2eMs.p95;
	}
	const kMax = Object.keys(k).length ? Math.ceil(Math.max(...Object.values(k)) * 10) / 10 : null;

	const sizeable = Object.entries(measured).filter(([c, m]) => c.endsWith("|warm") && m.rssPeakMb !== null && m.renderP95Ms !== null)
		.filter(([, m]) => m.rssPeakMb! * MEMORY_SAFETY <= inputs.workerMemoryLimitMb && m.renderP95Ms! <= inputs.renderTimeoutMs * 0.5);
	const fitting = sizeable.map(([, m]) => m.cards);
	const memLimited = fitting.length ? Math.max(...fitting) : null;
	const maxCardsCandidate = memLimited === null ? null : Math.min(memLimited, Math.ceil(inputs.maxClassCardsPd5 * 1.25));

	const slowest = Object.values(jobP95).length ? Math.max(...Object.values(jobP95)) : null;
	const waitModel = slowest === null ? [] : inputs.queuedCapCandidates.map(q => ({ queuedCap: q, worstCaseWaitMinutes: (q * inputs.activeSchools * slowest) / inputs.liveSlots / 60000 }));

	return {
		banner: BANNER,
		measured,
		assumptions: inputs,
		proposalInputs: {
			multiplierK: { perCell: k, max: kMax, note: "k = staging warm render p95 / sandbox baseline p95 at the same card count, maximum across cells, rounded up to 0.1" },
			perJobP95Ms: jobP95,
			maxCardsCandidate: { value: maxCardsCandidate, rule: `largest measured size with (peak RSS x ${MEMORY_SAFETY}) <= worker memory limit and render p95 <= 50% of the render timeout, capped at PD-5 max class x 1.25` },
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
