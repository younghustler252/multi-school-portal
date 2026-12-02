import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { isCalendarDay, todayInLagos } from "@/lib/school-day";

describe("isCalendarDay", () => {
	it("accepts real days, including leap days", () => {
		for (const ok of ["2026-11-05", "2028-02-29", "2000-02-29", "2026-02-28", "2026-04-30", "2026-12-31", "0004-02-29"]) expect(isCalendarDay(ok), ok).toBe(true);
	});
	it("refuses impossible days and wrong shapes", () => {
		for (const bad of ["2026-02-30", "2026-13-01", "2026-00-10", "2026-04-31", "2026-02-29", "1900-02-29", "2100-02-29", "2026-11-00", "2026-11-32", "2026-1-05", "26-11-05", "2026-11-05T00:00:00Z", "", "nonsense"]) {
			expect(isCalendarDay(bad), bad).toBe(false);
		}
	});
});

describe("todayInLagos", () => {
	it("is a zero-padded YYYY-MM-DD day", () => {
		expect(todayInLagos(new Date("2026-03-04T12:00:00Z"))).toBe("2026-03-04");
		expect(todayInLagos()).toMatch(/^\d{4}-\d{2}-\d{2}$/);
	});
	it("rolls the day over at midnight in Lagos (UTC+1), not at midnight UTC", () => {
		expect(todayInLagos(new Date("2026-12-02T22:59:59Z"))).toBe("2026-12-02"); // 23:59:59 in Lagos
		expect(todayInLagos(new Date("2026-12-02T23:00:00Z"))).toBe("2026-12-03"); // 00:00:00 in Lagos
		expect(todayInLagos(new Date("2026-12-03T00:00:00Z"))).toBe("2026-12-03"); // 01:00 in Lagos
	});
	it("is ahead of UTC late in the evening and agrees with UTC early in the day", () => {
		expect(todayInLagos(new Date("2026-06-15T23:30:00Z"))).toBe("2026-06-16");
		expect(todayInLagos(new Date("2026-06-15T00:30:00Z"))).toBe("2026-06-15");
	});
	it("crosses month, year and leap-day boundaries", () => {
		expect(todayInLagos(new Date("2026-12-31T23:00:00Z"))).toBe("2027-01-01");
		expect(todayInLagos(new Date("2026-01-31T23:30:00Z"))).toBe("2026-02-01");
		expect(todayInLagos(new Date("2028-02-28T23:00:00Z"))).toBe("2028-02-29");
		expect(todayInLagos(new Date("2028-02-29T23:00:00Z"))).toBe("2028-03-01");
		expect(todayInLagos(new Date("2027-02-28T23:00:00Z"))).toBe("2027-03-01");
	});
	it("always returns a real calendar day", () => {
		for (let h = 0; h < 24 * 400; h += 7) expect(isCalendarDay(todayInLagos(new Date(Date.UTC(2027, 11, 1) + h * 3600_000)))).toBe(true);
	});
});

describe("TypeScript target", () => {
	it("is ES2020 or newer, because lib/money.ts and statement-view.tsx use BigInt literals (TS2737 below ES2020)", () => {
		const config = JSON.parse(readFileSync(new URL("../../tsconfig.json", import.meta.url), "utf8"));
		const target = String(config.compilerOptions.target).toUpperCase();
		expect(target === "ESNEXT" || Number(/^ES(\d{4})$/.exec(target)?.[1] ?? 0) >= 2020, target).toBe(true);
	});
});
