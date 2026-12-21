// @vitest-environment jsdom
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import * as React from "react";
import * as ReactDom from "react-dom";
import pkg from "../../package.json";

describe("test React matches the application's React", () => {
	it("app code, Testing Library's CommonJS and package.json agree on one version", () => {
		const fromTestingLibrary = createRequire(createRequire(import.meta.url).resolve("@testing-library/react"));
		expect(React.version).toBe(pkg.dependencies.react);
		expect(ReactDom.version).toBe(pkg.dependencies["react-dom"]);
		expect((fromTestingLibrary("react") as typeof React).version).toBe(pkg.dependencies.react);
		expect((fromTestingLibrary("react-dom") as typeof ReactDom).version).toBe(pkg.dependencies["react-dom"]);
	});
});
