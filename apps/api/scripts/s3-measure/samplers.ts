import type { Probes } from "./proc-metrics";

export interface RedisMemory { usedMb: number; peakMb: number; maxMemoryMb: number }

export function parseRedisInfoMemory(text: string): RedisMemory | null {
	const get = (k: string) => { const m = new RegExp(`^${k}:(\\d+)\\r?$`, "m").exec(text); return m ? Number(m[1]) : null; };
	const used = get("used_memory"), peak = get("used_memory_peak"), max = get("maxmemory");
	return used === null || peak === null ? null : { usedMb: used / 1048576, peakMb: peak / 1048576, maxMemoryMb: (max ?? 0) / 1048576 };
}

export interface RedisLike { ping(): Promise<unknown>; info(section?: string): Promise<string> }
export interface DbLike { query(sql: string): Promise<{ rows: Array<{ total: string | number; active: string | number }> }> }

export const DB_CONNECTIONS_SQL = "SELECT count(*) AS total, count(*) FILTER (WHERE state = 'active') AS active FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()";

/** Background poller. Read-only against Redis (PING, INFO memory) and PostgreSQL (one pg_stat_activity count). Failures are recorded as null, never thrown. */
export class InfraPoller {
	private timer: NodeJS.Timeout | null = null;
	private redisUsed: number | null = null; private redisPeakServer: number | null = null; private ping: number | null = null;
	private dbTotal: number | null = null; private dbActive: number | null = null;
	constructor(private readonly redis: RedisLike, private readonly db: DbLike | null, private readonly everyMs = 1000) {}

	private async poll(): Promise<void> {
		try { const t = process.hrtime.bigint(); await this.redis.ping(); this.ping = Number(process.hrtime.bigint() - t) / 1e6; } catch { this.ping = null; }
		try { const m = parseRedisInfoMemory(await this.redis.info("memory")); this.redisUsed = m ? m.usedMb : null; this.redisPeakServer = m ? m.peakMb : null; } catch { this.redisUsed = null; }
		if (this.db) { try { const r = (await this.db.query(DB_CONNECTIONS_SQL)).rows[0]; this.dbTotal = Number(r.total); this.dbActive = Number(r.active); } catch { this.dbTotal = null; this.dbActive = null; } }
	}

	async start(): Promise<void> { await this.poll(); this.timer = setInterval(() => { void this.poll(); }, this.everyMs); this.timer.unref(); }
	stop(): void { if (this.timer) clearInterval(this.timer); this.timer = null; }
	serverPeakMb(): number | null { return this.redisPeakServer; }
	probes(): Probes {
		return {
			redisUsedMb: () => this.redisUsed,
			redisPingMs: () => { const p = this.ping; this.ping = null; return p; },
			dbConnections: () => this.dbTotal,
			dbActive: () => this.dbActive,
		};
	}
}
