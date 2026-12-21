import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const src = path.resolve(__dirname, "../../src");
const files = (dir: string): string[] => readdirSync(dir).flatMap(f => { const p = path.join(dir, f); return statSync(p).isDirectory() ? files(p) : [p]; });

describe("family and student routes stay clear of the Desk", () => {
	it("no family or learning page imports the Desk, and none of them names a Desk route", () => {
		const pages = ["family", "learning"].flatMap(d => files(path.join(src, "app/(dashboard)", d)));
		expect(pages.length).toBeGreaterThan(0);
		for (const f of pages) expect(readFileSync(f, "utf8"), f).not.toMatch(/report-desk|desk\/(overview|queue)|\/review\//);
	});
	it("the Desk code does not import the legacy report-card feature", () => {
		for (const f of files(path.join(src, "features/report-desk"))) expect(readFileSync(f, "utf8"), f).not.toMatch(/from ".*features\/report-cards|url:[^\n]*publish/);
	});
});
