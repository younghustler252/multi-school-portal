/*
| Redis facts captured read-only (INFO, and CONFIG GET when INFO lacks a field). Every value is either known or says WHY it is not, so "0" (a real
| `maxmemory 0`, meaning no limit) can never be confused with "the harness could not read it". Persistence (AOF/RDB), HA/failover and instance
| capacity are deliberately NOT read by the harness: they come from operator evidence (operator-evidence.ts).
*/
export type Probed<T> = { status: "ok"; value: T; source: string } | { status: "permission_denied" | "unavailable"; detail: string };

export interface RedisMeta {
	version: Probed<string>;
	mode: Probed<string>;
	maxmemoryBytes: Probed<number>;
	maxmemoryPolicy: Probed<string>;
	notes: string[];
}

export interface RedisInfoClient { info(section?: string): Promise<string>; config(...args: string[]): Promise<unknown> }

const DENIED = /NOPERM|no permissions|permission denied|NOAUTH|not allowed/i;
export const classify = (e: unknown): { status: "permission_denied" | "unavailable"; detail: string } => {
	const detail = e instanceof Error ? e.message : String(e);
	return { status: DENIED.test(detail) ? "permission_denied" : "unavailable", detail };
};

const field = (text: string, key: string): string | null => { const m = new RegExp(`^${key}:(.*?)\\r?$`, "m").exec(text); return m ? m[1] : null; };

async function section(client: RedisInfoClient, name: string): Promise<{ text: string } | { error: { status: "permission_denied" | "unavailable"; detail: string } }> {
	try { return { text: await client.info(name) }; } catch (e) { return { error: classify(e) }; }
}

async function configGet(client: RedisInfoClient, key: string): Promise<Probed<string>> {
	try {
		const r = await client.config("GET", key);
		if (Array.isArray(r) && r[0] === key && typeof r[1] === "string") return { status: "ok", value: r[1], source: `CONFIG GET ${key}` };
		return { status: "unavailable", detail: `CONFIG GET ${key} returned no value` };
	} catch (e) { return classify(e); }
}

export async function captureRedisMeta(client: RedisInfoClient): Promise<RedisMeta> {
	const notes: string[] = [];
	const server = await section(client, "server");
	const memory = await section(client, "memory");

	const fromInfo = (s: Awaited<ReturnType<typeof section>>, key: string, label: string): Probed<string> => {
		if ("error" in s) return s.error;
		const v = field(s.text, key);
		return v === null || v === "" ? { status: "unavailable", detail: `${label}: field "${key}" absent from the reply` } : { status: "ok", value: v, source: `INFO ${label}` };
	};

	const version = fromInfo(server, "redis_version", "server");
	const mode = fromInfo(server, "redis_mode", "server");

	let max = fromInfo(memory, "maxmemory", "memory");
	if (max.status !== "ok") { const c = await configGet(client, "maxmemory"); if (c.status === "ok") max = c; }
	let maxmemoryBytes: Probed<number>;
	if (max.status === "ok") {
		const n = Number(max.value);
		maxmemoryBytes = Number.isFinite(n) && n >= 0 ? { status: "ok", value: n, source: max.source } : { status: "unavailable", detail: `maxmemory value "${max.value}" is not a number` };
		if (maxmemoryBytes.status === "ok" && n === 0) notes.push("maxmemory is 0: Redis reports no memory limit is configured (a real value, not a missing one)");
	} else maxmemoryBytes = max;

	let policy = fromInfo(memory, "maxmemory_policy", "memory");
	if (policy.status !== "ok") { const c = await configGet(client, "maxmemory-policy"); if (c.status === "ok") policy = c; }

	return { version, mode, maxmemoryBytes, maxmemoryPolicy: policy, notes };
}

export const isKnown = <T>(p: Probed<T>): p is Extract<Probed<T>, { status: "ok" }> => p.status === "ok";
