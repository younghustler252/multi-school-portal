/* What a measurement run was made with. Every value says whether it was read, refused or unavailable: a missing value is never shown as 0. */
import { PUPPETEER_REVISIONS } from "puppeteer";

export type Reading<T> = { status: "ok"; value: T; source: string } | { status: "permission-denied" | "unavailable"; value: null; source: string };

export interface RedisReader { config(...args: string[]): Promise<unknown>; info(section?: string): Promise<string> }

async function reading<T>(source: string, fn: () => Promise<T | undefined>): Promise<Reading<T>> {
	try {
		const value = await fn();
		return value === undefined ? { status: "unavailable", value: null, source } : { status: "ok", value, source };
	} catch (e) {
		// Managed services refuse with NOPERM, or hide the command altogether ("unknown command").
		const denied = /NOPERM|unknown (sub)?command|not allowed|permission|denied/i.test((e as Error).message);
		return { status: denied ? "permission-denied" : "unavailable", value: null, source };
	}
}

const field = (info: string, key: string) => new RegExp(`^${key}:([^\\r\\n]*)`, "m").exec(info)?.[1]?.trim() || undefined;

/** Read-only: CONFIG GET and INFO. */
export async function readRedisMetadata(redis: RedisReader) {
	const config = async (key: string) => { const r = await redis.config("GET", key); return Array.isArray(r) && r[1] !== undefined ? String(r[1]) : undefined; };
	const info = (section: string, key: string) => reading(`INFO ${section}`, async () => field(await redis.info(section), key));
	let maxmemory = await reading("CONFIG GET maxmemory", async () => { const v = await config("maxmemory"); return v === undefined ? undefined : Number(v); });
	if (maxmemory.status !== "ok") {
		const fallback = await reading("INFO memory (CONFIG was not readable)", async () => { const v = field(await redis.info("memory"), "maxmemory"); return v === undefined ? undefined : Number(v); });
		if (fallback.status === "ok") maxmemory = fallback;
	}
	return {
		version: await info("server", "redis_version"),
		maxmemoryBytes: maxmemory, // 0 with status "ok" means Redis has no memory limit
		maxmemoryPolicy: await reading("CONFIG GET maxmemory-policy", () => config("maxmemory-policy")),
		aofEnabled: await info("persistence", "aof_enabled"),
		rdbLastSaveStatus: await info("persistence", "rdb_last_bgsave_status"),
		role: await info("replication", "role"),
		connectedReplicas: await info("replication", "connected_slaves"),
	};
}

export interface BrowserLike { version(): Promise<string>; process(): { spawnfile: string } | null }

export async function readBrowserMetadata(launch: () => Promise<BrowserLike>, close: () => Promise<void>) {
	const puppeteerVersion = (require("puppeteer/package.json") as { version: string }).version;
	try {
		const browser = await launch();
		return { puppeteerVersion, expectedChromeBuild: PUPPETEER_REVISIONS.chrome, browserVersion: await browser.version(), executablePath: browser.process()?.spawnfile ?? null, executableOverride: process.env.PUPPETEER_EXECUTABLE_PATH ?? null };
	} finally {
		await close();
	}
}

/** Facts the harness cannot safely read; the operator states them in the run config. */
export const OPERATOR_EVIDENCE_KEYS = ["redisPersistence", "redisHighAvailability", "instanceCapacity"] as const;
export type OperatorEvidence = Partial<Record<(typeof OPERATOR_EVIDENCE_KEYS)[number], string>>;
export const operatorSupplied = (e: OperatorEvidence | undefined) => Object.fromEntries(OPERATOR_EVIDENCE_KEYS.map(k => [k, e?.[k] ?? "not supplied"]));

export const LIMITATIONS = [
	"Only the class-PDF worker runs. Production runs it in one process with 12 other workers and the schedulers, so event-loop, CPU and memory figures are a lower bound.",
	"NODE_ENV is not \"production\", so the production database pool budget is not enforced.",
	"Results are not full production parity and must not be presented as such.",
] as const;
