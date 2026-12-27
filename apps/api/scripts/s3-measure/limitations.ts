/*
| What this harness does NOT reproduce. These statements are written into environment.json, summary.json and the derive output of every run, so a result
| can never be passed on as full production parity without them.
*/
export interface Limitation { id: string; text: string }

export function parityLimitations(ctx: { nodeEnv: string | undefined; processConnectionBudgetSet: boolean }): Limitation[] {
	return [
		{ id: "isolated-worker", text: "Only the class-PDF worker runs, in its own process. Production runs it inside one worker process together with 12 other workers and the schedulers (apps/api/src/infrastructure/jobs/index.ts), so event-loop lag, CPU contention and memory here are LOWER BOUNDS for production." },
		{ id: "db-pool-enforcement", text: `The run uses NODE_ENV=${ctx.nodeEnv ?? "(unset)"} because the gate refuses production. DB_PROCESS_CONNECTION_BUDGET is enforced only when NODE_ENV is production (apps/api/src/config/env.ts), so production database pool-budget enforcement is NOT exercised (DB_PROCESS_CONNECTION_BUDGET ${ctx.processConnectionBudgetSet ? "is set but not enforced" : "is not set"} in this run).` },
		{ id: "sequential", text: "One job is in flight at a time: no concurrency, no fairness between schools, no admission or scheduling behaviour is measured." },
		{ id: "isolated-queue", text: "Jobs run on a queue unique to this run, never on the production queue, and share Redis and storage with whatever else runs in staging." },
		{ id: "cpu-scope", text: "Worker CPU figures exclude Chromium's CPU; container throttling comes from the cgroup of the container the harness runs in, which matches the staging worker only if its limits are the same." },
		{ id: "not-production", text: "These are staging measurements, not production capacity. The 120-school readiness target is neither exercised by this harness nor a workload limit, and nothing here approves any D-1..D-7 value." },
	];
}
