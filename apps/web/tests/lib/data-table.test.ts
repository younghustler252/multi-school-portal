import { describe, expect, it } from "vitest";
import { ariaSortFor, nextSort, pageItems, rangeSummary } from "@/lib/data-table";

describe("nextSort", () => {
	it("starts ascending on a new column", () => {
		expect(nextSort(null, "name")).toEqual({ key: "name", direction: "asc" });
	});

	it("cycles asc -> desc -> none on the same column", () => {
		const asc = nextSort(null, "name");
		const desc = nextSort(asc, "name");
		expect(desc).toEqual({ key: "name", direction: "desc" });
		expect(nextSort(desc, "name")).toBeNull();
	});

	it("restarts at ascending when another column is chosen", () => {
		expect(nextSort({ key: "name", direction: "desc" }, "class")).toEqual({ key: "class", direction: "asc" });
	});
});

describe("ariaSortFor", () => {
	it("reports only the sorted column", () => {
		const sort = { key: "name", direction: "desc" as const };
		expect(ariaSortFor(sort, "name")).toBe("descending");
		expect(ariaSortFor(sort, "class")).toBe("none");
		expect(ariaSortFor({ key: "name", direction: "asc" }, "name")).toBe("ascending");
		expect(ariaSortFor(null, "name")).toBe("none");
	});
});

describe("rangeSummary", () => {
	it("describes a full page", () => {
		expect(rangeSummary({ page: 1, limit: 20, total: 134 })).toBe("1–20 of 134");
	});

	it("clips the last page to the total", () => {
		expect(rangeSummary({ page: 7, limit: 20, total: 134 })).toBe("121–134 of 134");
	});

	it("returns null when there is nothing to show", () => {
		expect(rangeSummary({ page: 1, limit: 20, total: 0 })).toBeNull();
		expect(rangeSummary({ page: 9, limit: 20, total: 10 })).toBeNull();
		expect(rangeSummary({ page: 0, limit: 20, total: 10 })).toBeNull();
		expect(rangeSummary({ page: 1, limit: 0, total: 10 })).toBeNull();
	});
});

describe("pageItems", () => {
	it("lists every page when there are few", () => {
		expect(pageItems(1, 3)).toEqual([1, 2, 3]);
		expect(pageItems(2, 5)).toEqual([1, 2, 3, 4, 5]);
	});

	it("collapses far pages into gaps", () => {
		expect(pageItems(1, 10)).toEqual([1, 2, "gap", 10]);
		expect(pageItems(5, 10)).toEqual([1, "gap", 4, 5, 6, "gap", 10]);
		expect(pageItems(10, 10)).toEqual([1, "gap", 9, 10]);
	});

	it("shows the page instead of a gap that would hide just one", () => {
		expect(pageItems(4, 10)).toEqual([1, 2, 3, 4, 5, "gap", 10]);
		expect(pageItems(7, 10)).toEqual([1, "gap", 6, 7, 8, 9, 10]);
	});

	it("handles a single page, no pages and an out-of-range current page", () => {
		expect(pageItems(1, 1)).toEqual([1]);
		expect(pageItems(1, 0)).toEqual([]);
		expect(pageItems(99, 4)).toEqual([1, 2, 3, 4]);
	});
});
