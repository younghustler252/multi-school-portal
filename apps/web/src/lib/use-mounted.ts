import { useSyncExternalStore } from "react";

const subscribe = () => () => {};

/** False during server rendering and the first client render, true afterwards. For values that only exist in the browser (like the saved theme). */
export function useMounted(): boolean {
	return useSyncExternalStore(subscribe, () => true, () => false);
}
