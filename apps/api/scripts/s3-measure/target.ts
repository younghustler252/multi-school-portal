/*
| Full identity of each service the harness would connect to. Hostnames alone are not enough: a Redis instance holds several databases, a
| pooler host serves many PostgreSQL projects, and a storage host holds several buckets.
|   redis     host:port/db
|   postgres  user@host:port/database
|   storage   host:port/bucket
*/
export type Service = "redis" | "postgres" | "storage";
export const SERVICES: readonly Service[] = ["redis", "postgres", "storage"];
export interface TargetIdentity { host: string; id: string }
export interface TrustedPolicy { allow: Record<Service, string[]>; deny: string[] }

const URL_OVERRIDES = ["host", "hostaddr", "port", "user", "dbname", "database"];
const EMPTY: TargetIdentity = { host: "", id: "" };

export function redisIdentity(host: string, port: number | string, db: number | string = 0): TargetIdentity {
	const h = host.trim().toLowerCase();
	return h ? { host: h, id: `${h}:${port}/${db}` } : EMPTY;
}

export function postgresIdentity(url: string | undefined): TargetIdentity {
	try {
		const u = new URL(url ?? "");
		const database = decodeURIComponent(u.pathname.slice(1));
		// A query parameter such as ?host= silently replaces the part we would check.
		if (!u.hostname || !database || URL_OVERRIDES.some(k => u.searchParams.has(k))) return EMPTY;
		const host = u.hostname.toLowerCase();
		return { host, id: `${decodeURIComponent(u.username)}@${host}:${u.port || 5432}/${database}` };
	} catch { return EMPTY; }
}

export function storageIdentity(url: string | undefined, bucket: string | undefined): TargetIdentity {
	try {
		const u = new URL(url ?? "");
		if (!u.hostname || !bucket) return EMPTY;
		const host = u.hostname.toLowerCase();
		return { host, id: `${host}:${u.port || (u.protocol === "http:" ? 80 : 443)}/${bucket}` };
	} catch { return EMPTY; }
}

/** Fails closed: a missing or malformed list is a reason to refuse, never an empty list that allows everything. */
export function parseTrustedPolicy(allowRaw: string | undefined, denyRaw: string | undefined): { policy: TrustedPolicy | null; problems: string[] } {
	const problems: string[] = [];
	const allow = { redis: [] as string[], postgres: [] as string[], storage: [] as string[] };
	try {
		const parsed = JSON.parse(allowRaw ?? "") as Record<string, unknown>;
		for (const s of SERVICES) {
			const list = parsed?.[s];
			if (Array.isArray(list) && list.length && list.every(v => typeof v === "string" && v)) allow[s] = list as string[];
			else problems.push(`S3H_TRUSTED_STAGING_TARGETS.${s} must be a non-empty list of identities`);
		}
	} catch { problems.push("S3H_TRUSTED_STAGING_TARGETS is not set or is not JSON (trusted staging allowlist, set outside the run config)"); }
	const deny = (denyRaw ?? "").split(",").map(v => v.trim()).filter(Boolean);
	if (!deny.length) problems.push("S3H_PRODUCTION_DENYLIST is not set (comma separated production hosts or identities, set outside the run config)");
	return { policy: problems.length ? null : { allow, deny }, problems };
}
