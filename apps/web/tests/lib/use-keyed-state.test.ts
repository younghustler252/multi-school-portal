import { describe, expect, it, vi } from "vitest";
import { sameDeps, useKeyedState } from "@/lib/use-keyed-state";
import { renderHook } from "../helpers/render-hook";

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

interface ProbeProps<T> {
	key: string;
	initial: (key: string) => T;
}

function useProbe<T>(props: ProbeProps<T>) {
	return useKeyedState([props.key], () => props.initial(props.key));
}

function useTwoProbes(props: ProbeProps<string>) {
	const first = useKeyedState([props.key], () => props.initial(props.key));
	const second = useKeyedState([props.key], () => props.initial(props.key));
	return { first, second };
}

async function start<T>(initial: (key: string) => T, key = "a", strict = false) {
	const spy = vi.fn(initial);
	const hook = renderHook(useProbe<T>, { key, initial: spy }, { strict });
	await hook.mount();
	return {
		hook,
		spy,
		move: (next: string) => hook.rerender({ key: next, initial: spy }),
		set: (next: T | ((prev: T) => T)) => hook.act(() => hook.result[1](next)),
	};
}

describe("useKeyedState", () => {
	it("starts from the initial value on the first render, evaluating the initializer once", async () => {
		const { hook, spy } = await start((key) => `initial-${key}`);
		expect(hook.result[0]).toBe("initial-a");
		expect(spy).toHaveBeenCalledTimes(1);
		await hook.unmount();
	});

	it("keeps the user's edits while the dependencies are unchanged", async () => {
		const { hook, spy, move, set } = await start((key) => `initial-${key}`);
		await set("edited");
		expect(hook.result[0]).toBe("edited");
		await move("a");
		await move("a");
		expect(hook.result[0]).toBe("edited");
		expect(spy).toHaveBeenCalledTimes(1);
		await hook.unmount();
	});

	it("starts over from a fresh initial value when the dependencies change", async () => {
		const { hook, spy, move, set } = await start((key) => `initial-${key}`);
		await set("edited");
		const before = hook.renders;
		await move("b");
		expect(hook.result[0]).toBe("initial-b");
		expect(spy).toHaveBeenCalledTimes(2);
		expect(spy).toHaveBeenLastCalledWith("b");
		expect(hook.all.slice(before).map(([value]) => value)).not.toContain("edited");
		await set("edited-b");
		await move("a");
		expect(hook.result[0]).toBe("initial-a");
		await hook.unmount();
	});

	it("evaluates the initializer once per set of dependencies and keeps the value's identity on later renders", async () => {
		const { hook, spy, move } = await start((key) => ({ key, items: [key] }));
		const first = hook.result[0];
		await move("a");
		expect(hook.result[0]).toBe(first);

		await move("b");
		const second = hook.result[0];
		expect(second).not.toBe(first);
		expect(second.key).toBe("b");
		await move("b");
		await move("b");
		expect(hook.result[0]).toBe(second);
		expect(hook.result[0].items).toBe(second.items);
		expect(spy).toHaveBeenCalledTimes(2);
		await hook.unmount();
	});

	it("applies functional updates to the current value, one after another", async () => {
		const { hook, set } = await start(() => 0);
		await hook.act(() => {
			hook.result[1]((n) => n + 1);
			hook.result[1]((n) => n + 1);
			hook.result[1]((n) => n * 10);
		});
		expect(hook.result[0]).toBe(20);
		await set((n) => n + 5);
		expect(hook.result[0]).toBe(25);
		await hook.unmount();
	});

	it("applies a functional update after a dependency change to the new initial value, not the previous one", async () => {
		const { hook, move, set } = await start<number>((key) => (key === "a" ? 1 : 50));
		await set(100);
		expect(hook.result[0]).toBe(100);
		await move("b");
		const seen: number[] = [];
		await set((prev) => {
			seen.push(prev);
			return prev + 1;
		});
		expect(seen).toEqual([50]);
		expect(hook.result[0]).toBe(51);
		await hook.unmount();
	});

	it("ignores a setter from earlier dependencies once the dependencies have changed", async () => {
		const { hook, move, set } = await start((key) => `initial-${key}`);
		const staleSet = hook.result[1];
		await move("b");
		await hook.act(() => staleSet("late write from a"));
		expect(hook.result[0]).toBe("initial-b");
		await hook.act(() => staleSet((prev) => `${prev} (late)`));
		expect(hook.result[0]).toBe("initial-b");
		await set("real edit");
		expect(hook.result[0]).toBe("real edit");
		await hook.unmount();
	});

	it("resets every keyed state that shares the same dependencies together", async () => {
		const spy = vi.fn((key: string) => `initial-${key}`);
		const hook = renderHook(useTwoProbes, { key: "a", initial: spy });
		await hook.mount();
		await hook.act(() => {
			hook.result.first[1]("first edit");
			hook.result.second[1]("second edit");
		});
		expect([hook.result.first[0], hook.result.second[0]]).toEqual(["first edit", "second edit"]);
		await hook.rerender({ key: "b", initial: spy });
		expect([hook.result.first[0], hook.result.second[0]]).toEqual(["initial-b", "initial-b"]);
		await hook.unmount();
	});
});

describe("useKeyedState under StrictMode", () => {
	it("really repeats the initializer in development, so the tests below are not vacuous", async () => {
		const plain = await start((key) => ({ key }));
		const strict = await start((key) => ({ key }), "a", true);
		expect(plain.spy).toHaveBeenCalledTimes(1);
		expect(strict.spy.mock.calls.length).toBeGreaterThan(1);
		await plain.hook.unmount();
		await strict.hook.unmount();
	});

	it("starts from the initial value and keeps one stable value once mounted", async () => {
		const { hook, spy, move } = await start((key) => ({ key, items: [key] }), "a", true);
		expect(hook.result[0]).toEqual({ key: "a", items: ["a"] });
		expect(spy.mock.calls.every(([key]) => key === "a")).toBe(true);
		const mounted = hook.result[0];
		const calls = spy.mock.calls.length;
		await move("a");
		await move("a");
		expect(hook.result[0]).toBe(mounted);
		expect(spy.mock.calls.length).toBe(calls);
		await hook.unmount();
	});

	it("keeps edits while the dependencies are unchanged", async () => {
		const { hook, spy, move, set } = await start((key) => `initial-${key}`, "a", true);
		await set("edited");
		const calls = spy.mock.calls.length;
		await move("a");
		await move("a");
		expect(hook.result[0]).toBe("edited");
		expect(spy.mock.calls.length).toBe(calls);
		await hook.unmount();
	});

	it("resets to the new key's initial value when the dependencies change, and settles", async () => {
		const { hook, spy, move, set } = await start((key) => ({ key, items: [key] }), "a", true);
		await set({ key: "edited", items: [] });
		const before = hook.renders;
		await move("b");
		expect(hook.result[0]).toEqual({ key: "b", items: ["b"] });
		expect(hook.all.slice(before).some(([value]) => value.key === "edited")).toBe(false);

		const settled = hook.result[0];
		const calls = spy.mock.calls.length;
		await move("b");
		await move("b");
		expect(hook.result[0]).toBe(settled);
		expect(spy.mock.calls.length).toBe(calls);

		await set({ key: "edited-b", items: [] });
		await move("b");
		expect(hook.result[0].key).toBe("edited-b");
		await move("a");
		expect(hook.result[0]).toEqual({ key: "a", items: ["a"] });
		await hook.unmount();
	});

	it("applies functional updates to the current value, one after another", async () => {
		const { hook, set } = await start(() => 0, "a", true);
		await hook.act(() => {
			hook.result[1]((n) => n + 1);
			hook.result[1]((n) => n + 1);
			hook.result[1]((n) => n * 10);
		});
		expect(hook.result[0]).toBe(20);
		await set((n) => n + 5);
		expect(hook.result[0]).toBe(25);
		await hook.unmount();
	});

	it("applies a functional update after a key change to the new key's value, not the previous key's", async () => {
		const { hook, move, set } = await start<number>((key) => (key === "a" ? 1 : 50), "a", true);
		await set(100);
		expect(hook.result[0]).toBe(100);
		await move("b");
		const seen: number[] = [];
		await set((prev) => {
			seen.push(prev);
			return prev + 1;
		});
		expect(seen.length).toBeGreaterThan(0);
		expect(seen.every((prev) => prev === 50)).toBe(true);
		expect(hook.result[0]).toBe(51);
		await hook.unmount();
	});

	it("ignores a setter from earlier dependencies once the dependencies have changed", async () => {
		const { hook, move, set } = await start((key) => `initial-${key}`, "a", true);
		const staleSet = hook.result[1];
		await move("b");
		await hook.act(() => staleSet("late write from a"));
		await hook.act(() => staleSet((prev) => `${prev} (late)`));
		expect(hook.result[0]).toBe("initial-b");
		await set("real edit");
		expect(hook.result[0]).toBe("real edit");
		await hook.unmount();
	});
});
