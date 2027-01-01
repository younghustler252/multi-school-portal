import { collectBrowserInfo } from "./browser-info";
import { RUN_ENV } from "./procs";
import { readFileSync } from "node:fs";
import { arch, platform } from "node:os";

export interface Expectations { nodeMajor?: number; chromiumMajor?: number; puppeteer?: string }
export interface EnvReport {
	node: string; platform: string; arch: string; runsFromCompiledJs: boolean;
	puppeteerVersion: string | null; executablePath: string | null; executablePathFromEnv: boolean; browserVersion: string | null;
	cgroup: { cpuMax: string | null; memoryMax: string | null };
	staleMarkerSet: boolean;
	problems: string[];
}

export function checkExpectations(report: Pick<EnvReport, "node" | "puppeteerVersion" | "browserVersion" | "platform">, want: Expectations): string[] {
	const problems: string[] = [];
	if (report.platform !== "linux") problems.push(`platform ${report.platform} is not supported; the measurement image must be Linux`);
	if (want.nodeMajor !== undefined && Number(report.node.replace(/^v/, "").split(".")[0]) !== want.nodeMajor) problems.push(`node ${report.node} does not match expected major ${want.nodeMajor}`);
	if (want.puppeteer !== undefined && report.puppeteerVersion !== want.puppeteer) problems.push(`puppeteer ${report.puppeteerVersion ?? "unknown"} does not match expected ${want.puppeteer}`);
	if (want.chromiumMajor !== undefined) {
		const major = Number(/(\d+)\./.exec(report.browserVersion ?? "")?.[1] ?? NaN);
		if (major !== want.chromiumMajor) problems.push(`chromium ${report.browserVersion ?? "unknown"} does not match expected major ${want.chromiumMajor}`);
	}
	return problems;
}

const readOr = (path: string): string | null => { try { return readFileSync(path, "utf8").trim(); } catch { return null; } };

export function parseArgs(argv: string[]): Expectations {
	const want: Expectations = {};
	for (let i = 0; i < argv.length; i++) {
		const v = argv[i + 1];
		if (argv[i] === "--expect-node-major" && v) want.nodeMajor = Number(v);
		if (argv[i] === "--expect-chromium-major" && v) want.chromiumMajor = Number(v);
		if (argv[i] === "--expect-puppeteer" && v) want.puppeteer = v;
	}
	return want;
}

async function main() {
	const want = parseArgs(process.argv.slice(2));
	const { browserService } = await import("../../src/infrastructure/pdf/browser.service");
	const puppeteer = (await import("puppeteer")).default;
	let info: Awaited<ReturnType<typeof collectBrowserInfo>> | null = null;
	const problems: string[] = [];
	try {
		info = await collectBrowserInfo({ browser: await browserService.getBrowser(), puppeteer, puppeteerEntry: require.resolve("puppeteer"), env: process.env });
	} catch (e) { problems.push(`chromium could not be launched: ${e instanceof Error ? e.message : String(e)}`); }
	finally { await browserService.shutdown().catch(() => undefined); }
	const report: EnvReport = {
		node: process.version, platform: platform(), arch: arch(), runsFromCompiledJs: __filename.endsWith(".js"),
		puppeteerVersion: info?.puppeteerVersion ?? null, executablePath: info?.executablePath ?? null,
		executablePathFromEnv: info?.executablePathFromEnv ?? false, browserVersion: info?.browserVersion ?? null,
		cgroup: { cpuMax: readOr("/sys/fs/cgroup/cpu.max"), memoryMax: readOr("/sys/fs/cgroup/memory.max") },
		staleMarkerSet: RUN_ENV in process.env,
		problems,
	};
	report.problems.push(...checkExpectations(report, want));
	console.log(JSON.stringify(report, null, 2));
	process.exit(report.problems.length ? 2 : 0);
}

if (require.main === module) void main();
