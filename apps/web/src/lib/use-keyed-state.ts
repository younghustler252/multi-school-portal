import { useState } from "react";

/** True when both lists have the same length and every item is the same value (Object.is). */
export function sameDeps(a: readonly unknown[], b: readonly unknown[]): boolean {
	return a.length === b.length && a.every((item, i) => Object.is(item, b[i]));
}

/**
 * State that starts over from `initial()` whenever `deps` change. Use it instead of an effect that copies props or query
 * data into state: the state belongs to one set of inputs, and a new set of inputs gets fresh state in the same render.
 *
 * Nothing runs in an effect, so there is no extra render with stale values. The setter works like useState's setter
 * (a value or an updater) and always applies to the state of the inputs that were current when it was created.
 */
export function useKeyedState<T>(deps: readonly unknown[], initial: () => T) {
	const [slot, setSlot] = useState(() => ({ deps, value: initial() }));
	const value = sameDeps(slot.deps, deps) ? slot.value : initial();
	function set(next: T | ((prev: T) => T)) {
		setSlot((prev) => {
			const base = sameDeps(prev.deps, deps) ? prev.value : initial();
			return { deps, value: typeof next === "function" ? (next as (prev: T) => T)(base) : next };
		});
	}
	return [value, set] as const;
}
