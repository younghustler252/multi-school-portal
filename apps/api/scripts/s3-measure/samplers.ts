import type { InfraMetrics } from "./types";

export interface Probes { redisUsedMb: () => number | null; redisPingMs: () => number | null; dbConnections: () => number | null; dbActive: () => number | null }

/** Peaks of the shared services over one measured window. Sampled by the controller, so it adds nothing to the worker's figures. */
export class InfraWindow {
	private timer: NodeJS.Timeout | null = null;
	private redis: number | null = null; private db: number | null = null; private active: number | null = null; private pings: number[] = [];
	constructor(private readonly probes: Probes, private readonly everyMs = 250) {}

	private tick = () => {
		const max = (a: number | null, b: number | null) => (b === null ? a : Math.max(a ?? 0, b));
		this.redis = max(this.redis, this.probes.redisUsedMb()); this.db = max(this.db, this.probes.dbConnections()); this.active = max(this.active, this.probes.dbActive());
		const p = this.probes.redisPingMs(); if (p !== null) this.pings.push(p);
	};

	begin(): void { this.redis = this.db = this.active = null; this.pings = []; this.tick(); this.timer = setInterval(this.tick, this.everyMs); this.timer.unref(); }

	end(): InfraMetrics {
		if (this.timer) clearInterval(this.timer);
		this.timer = null; this.tick();
		const sorted = [...this.pings].sort((a, b) => a - b);
		return { redisUsedPeakMb: this.redis, redisPingP99Ms: sorted.length ? sorted[Math.max(0, Math.ceil(0.99 * sorted.length) - 1)] : null, dbConnectionsPeak: this.db, dbActivePeak: this.active };
	}
}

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
