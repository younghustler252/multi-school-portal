import { readFileSync } from "node:fs";
import path from "node:path";

export interface BrowserInfo { puppeteerVersion: string | null; executablePath: string | null; executablePathFromEnv: boolean; browserVersion: string }

export interface BrowserInfoDeps {
	browser: { version(): Promise<string> };
	puppeteer: { executablePath(...args: any[]): string | Promise<string> };
	puppeteerEntry: string;
	env?: NodeJS.ProcessEnv;
}

/** Version of the installed puppeteer package: nearest package.json named "puppeteer" above its entry file (the package may not export ./package.json). */
export function puppeteerPackageVersion(entryFile: string, read: (p: string) => string = p => readFileSync(p, "utf8")): string | null {
	for (let dir = path.dirname(entryFile), i = 0; i < 6; i++, dir = path.dirname(dir)) {
		try { const j = JSON.parse(read(path.join(dir, "package.json"))); if (j.name === "puppeteer" && typeof j.version === "string") return j.version; } catch { /* keep walking */ }
	}
	return null;
}

export async function collectBrowserInfo(d: BrowserInfoDeps): Promise<BrowserInfo> {
	const env = d.env ?? process.env;
	let executablePath: string | null = null;
	try { executablePath = (await d.puppeteer.executablePath()) || null; } catch { executablePath = null; }
	return { puppeteerVersion: puppeteerPackageVersion(d.puppeteerEntry), executablePath, executablePathFromEnv: !!env.PUPPETEER_EXECUTABLE_PATH, browserVersion: await d.browser.version() };
}
