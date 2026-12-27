/*
| Checks a measurement image BEFORE any run: Node, Puppeteer, Chromium, /proc, and that killing a worker really leaves no browser behind.
| Connects to nothing and needs no configuration (run it with `docker run --network none`). Exit 0 = ready.
*/
import { readFileSync } from "node:fs";
import path from "node:path";
import { browserService } from "../../src/infrastructure/pdf/browser.service";
import { WorkerChild } from "./child";
import { readBrowserMetadata } from "./metadata";
import { browserProcesses, listProcesses } from "./process-tree";

/** `exclusiveHost: false` is for the test suite, where other tests may run their own browser; a measurement image must be exclusive. */
export async function preflight({ exclusiveHost = true } = {}) {
	const problems: string[] = [];
	const wantNode = readFileSync(path.resolve(__dirname, "../../../../.nvmrc"), "utf8").trim().replace(/^v/, "");
	if (process.versions.node.split(".")[0] !== wantNode.split(".")[0]) problems.push(`Node ${process.versions.node} does not match .nvmrc (${wantNode})`);
	if (listProcesses() === null) problems.push("/proc is not readable");
	if (exclusiveHost && browserProcesses().length) problems.push("browser processes are already running");

	const browser = await readBrowserMetadata(() => browserService.getBrowser(), () => browserService.shutdown());

	if (!browser.executableOverride && !browser.browserVersion.endsWith(`/${browser.expectedChromeBuild}`)) problems.push(`Chromium ${browser.browserVersion} is not the build this Puppeteer expects (${browser.expectedChromeBuild})`);

	const worker = await WorkerChild.start([path.resolve(__dirname, "selftest-worker.ts")]);
	const started = worker.tree().length;
	const cleanup = await worker.kill("SIGKILL");
	const stray = exclusiveHost ? browserProcesses() : [];
	if (!started) problems.push("self-test: the worker started no browser process");
	if (cleanup.survivors.length || stray.length) problems.push(`self-test: processes survived the kill (${[...cleanup.survivors, ...stray].join(", ")})`);

	return { ok: problems.length === 0, problems, node: process.version, gitSha: process.env.GIT_SHA ?? null, browser, killSelfTest: { started, ...cleanup, stray: stray.length } };
}

if (require.main === module) {
	preflight().then(r => { console.log(JSON.stringify(r, null, 2)); process.exit(r.ok ? 0 : 1); }, e => { console.error(`preflight failed: ${(e as Error).message}`); process.exit(1); });
}
