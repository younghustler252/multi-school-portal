import { vi } from "vitest";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";

/*
| Renders a hook with React's real renderer, without a DOM library. The probe component renders nothing, so the
| container only has to be accepted by createRoot; no element is ever created. React also reads window.event to pick
| an update priority and the focused element when it commits, so a bare window is stubbed (vitest restores globals after each test). Use it for hooks that hold state.
*/

type ActGlobal = typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };

function stubContainer(): Element {
	const noop = () => undefined;
	const doc = { addEventListener: noop, removeEventListener: noop };
	return { nodeType: 1, nodeName: "DIV", tagName: "DIV", ownerDocument: doc, addEventListener: noop, removeEventListener: noop, childNodes: [] } as unknown as Element;
}

export function renderHook<P, R>(useHook: (props: P) => R, initialProps: P) {
	(globalThis as ActGlobal).IS_REACT_ACT_ENVIRONMENT = true;
	vi.stubGlobal("window", { event: undefined, document: { activeElement: null, body: null }, HTMLIFrameElement: class {} });
	const seen: R[] = [];
	function Probe(props: { hookProps: P; onResult: (result: R) => void }) {
		props.onResult(useHook(props.hookProps));
		return null;
	}
	const root = createRoot(stubContainer());
	const render = (hookProps: P) => act(() => root.render(createElement(Probe, { hookProps, onResult: (result) => seen.push(result) })));
	return {
		mount: () => render(initialProps),
		rerender: render,
		unmount: () => act(() => root.unmount()),
		get result(): R {
			return seen[seen.length - 1];
		},
		get renders(): number {
			return seen.length;
		},
		get all(): readonly R[] {
			return seen;
		},
		act,
	};
}
