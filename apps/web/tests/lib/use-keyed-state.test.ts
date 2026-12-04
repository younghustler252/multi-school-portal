import { describe, expect, it } from "vitest";
import { sameDeps } from "@/lib/use-keyed-state";

describe("sameDeps", () => {
	it("is true for the same values in the same order", () => {
		const o = {};
		expect(sameDeps([1, "a", o, null], [1, "a", o, null])).toBe(true);
		expect(sameDeps([], [])).toBe(true);
	});
	it("is false when a value changes, including a new object with the same content", () => {
		expect(sameDeps([1], [2])).toBe(false);
		expect(sameDeps([{}], [{}])).toBe(false);
		expect(sameDeps([undefined], [null])).toBe(false);
	});
	it("is false for different lengths", () => expect(sameDeps([1], [1, 2])).toBe(false));
	it("treats NaN as the same value", () => expect(sameDeps([NaN], [NaN])).toBe(true));
});
