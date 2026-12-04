import { useState } from "react";

/** True when both lists have the same length and every item is the same value (Object.is). */
export function sameDeps(a: readonly unknown[], b: readonly unknown[]): boolean {
	return a.length === b.length && a.every((item, i) => Object.is(item, b[i]));
}

interface Slot<T> {
	deps: readonly unknown[];
	value: T;
}

/**
 * State that starts over from `initial()` whenever `deps` change. Use it instead of an effect that copies props or query
 * data into state: the state belongs to one set of inputs, and a new set of inputs gets fresh state in the same render.
 *
 * The first render with new inputs stores the fresh state right away (React's "adjust state while rendering" pattern),
 * so `initial()` runs once per set of inputs and the value keeps the same identity on every later render until it is set.
 * `initial` must be pure. `deps` must be stable between renders when nothing changed (state, props, query data or
 * primitives, not values built during render), or the state would start over on every render.
 *
 * The setter works like useState's setter (a value or an updater). It applies to the state of the inputs that were current
 * when it was created; once the inputs have changed, a setter from the earlier inputs does nothing.
 */
export function useKeyedState<T>(deps: readonly unknown[], initial: () => T) {
	const [stored, setStored] = useState<Slot<T>>(() => ({ deps, value: initial() }));
	let slot = stored;
	if (!sameDeps(stored.deps, deps)) {
		slot = { deps, value: initial() };
		setStored(slot);
	}
	const slotDeps = slot.deps;
	function set(next: T | ((prev: T) => T)) {
		setStored((prev) => {
			if (!sameDeps(prev.deps, slotDeps)) return prev;
			const value = typeof next === "function" ? (next as (prev: T) => T)(prev.value) : next;
			return Object.is(value, prev.value) ? prev : { deps: prev.deps, value };
		});
	}
	return [slot.value, set] as const;
}
