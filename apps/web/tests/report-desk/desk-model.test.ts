import { describe, expect, it } from "vitest";
import { ApiError } from "@/lib/api/api-error";
import { termOptions, elapsedLabel, failureOf, filtersFromSearch, filtersToSearch, lastPageOf, pageState, withFilter } from "@/features/report-desk/lib/desk-model";

const meta = (o: Partial<{ total: number; page: number; totalPages: number }> = {}) => ({ total: 0, page: 1, limit: 25, totalPages: 0, hasNext: false, hasPrev: false, ...o });
const err = (status: number | null) => new ApiError({ message: "API said so", status, code: "X" as never });

describe("filters and the address bar", () => {
	it("round-trips, leaving defaults out", () => {
		const f = { classId: "c1", status: "submitted" as const, attention: "stale_source" as const, page: 3 };
		expect(filtersFromSearch(filtersToSearch(f))).toEqual(f);
		expect(filtersToSearch({ page: 1 }).toString()).toBe("");
	});
	it("drops unknown enum values and bad pages instead of sending them", () => {
		const f = filtersFromSearch(new URLSearchParams("status=overdue&attention=late&page=-2"));
		expect(f).toEqual({ page: 1 });
	});
	it("a changed filter goes back to page 1, a changed page keeps filters", () => {
		expect(withFilter({ page: 4, classId: "a" }, { classId: "b" })).toEqual({ page: 1, classId: "b" });
		expect(withFilter({ page: 4, classId: "a" }, { page: 5 })).toEqual({ page: 5, classId: "a" });
	});
});

describe("page state", () => {
	it("keeps the real total for an out-of-range page", () => {
		expect(pageState(meta({ total: 30, page: 9, totalPages: 2 }), 0)).toBe("out_of_range");
		expect(lastPageOf(meta({ total: 30, totalPages: 2 }))).toBe(2);
	});
	it("tells empty from loading from rows", () => {
		expect(pageState(undefined, 0)).toBe("loading");
		expect(pageState(meta(), 0)).toBe("empty");
		expect(pageState(meta({ total: 1, totalPages: 1 }), 1)).toBe("rows");
	});
});

describe("failureOf", () => {
	it("maps the statuses the Desk handles and keeps the API message", () => {
		expect(failureOf(err(403)).kind).toBe("forbidden");
		expect(failureOf(err(404)).kind).toBe("not_found");
		expect(failureOf(err(409)).kind).toBe("conflict");
		expect(failureOf(err(422)).kind).toBe("conflict");
		expect(failureOf(err(null)).kind).toBe("unreachable");
		expect(failureOf(err(403)).message).toBe("API said so");
		expect(failureOf(new Error("boom")).kind).toBe("unknown");
	});
});

describe("elapsedLabel", () => {
	const now = new Date("2026-12-19T12:00:00Z");
	it("is informational wording only", () => {
		expect(elapsedLabel("2026-12-16T12:00:00Z", now)).toBe("3 days ago");
		expect(elapsedLabel("2026-12-19T09:00:00Z", now)).toBe("3 hours ago");
		expect(elapsedLabel(null, now)).toBeNull();
		expect(elapsedLabel("2020-01-01T00:00:00Z", now)).not.toMatch(/overdue|late|breach|sla/i);
	});
});

describe("termOptions", () => {
	it("flattens sessions into labelled terms in the order given, tolerating no data", () => {
		expect(termOptions([{ name: "2026/2027", terms: [{ id: "a", name: "First term" }, { id: "b", name: "Second term" }] }, { name: "2025/2026" }])).toEqual([
			{ id: "a", label: "2026/2027, First term" }, { id: "b", label: "2026/2027, Second term" },
		]);
		expect(termOptions(undefined)).toEqual([]);
	});
});
