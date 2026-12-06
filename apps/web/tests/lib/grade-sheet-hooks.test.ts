import { describe, it, expect, beforeEach } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import { gradeKeys, invalidateSheetQueries, refreshSchemes } from "@/features/grades/hooks/use-grade-sheets";

let qc: QueryClient;
const keys = {
	detailA: gradeKeys.sheet("cs-a"),
	detailB: gradeKeys.sheet("cs-b"),
	list: gradeKeys.sheets({ page: 1 }),
	results: gradeKeys.results({ page: 1 }),
	schemes: gradeKeys.schemes(),
	scales: gradeKeys.scales(),
};
const stale = (key: readonly unknown[]) => qc.getQueryState(key)?.isInvalidated === true;

beforeEach(() => {
	qc = new QueryClient();
	for (const key of Object.values(keys)) qc.setQueryData(key, {});
});

describe("invalidateSheetQueries", () => {
	it("invalidates every cached sheet detail and every sheet list", async () => {
		await invalidateSheetQueries(qc);
		expect(stale(keys.detailA)).toBe(true);
		expect(stale(keys.detailB)).toBe(true);
		expect(stale(keys.list)).toBe(true);
	});

	it("leaves results, schemes and scales alone", async () => {
		await invalidateSheetQueries(qc);
		expect(stale(keys.results)).toBe(false);
		expect(stale(keys.schemes)).toBe(false);
		expect(stale(keys.scales)).toBe(false);
	});
});

describe("refreshSchemes (after a scheme save or delete)", () => {
	it("invalidates the schemes query and the cached draft sheets", async () => {
		await refreshSchemes(qc);
		expect(stale(keys.schemes)).toBe(true);
		expect(stale(keys.detailA)).toBe(true);
		expect(stale(keys.detailB)).toBe(true);
		expect(stale(keys.list)).toBe(true);
	});

	it("does not touch scales or results", async () => {
		await refreshSchemes(qc);
		expect(stale(keys.scales)).toBe(false);
		expect(stale(keys.results)).toBe(false);
	});
});
