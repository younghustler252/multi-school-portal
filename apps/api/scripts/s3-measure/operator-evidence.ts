/*
| Facts the harness cannot or must not read itself, supplied by the operator who owns the staging platform and checked before any run: Redis persistence,
| HA/failover and instance capacity, plus the staging worker's image and limits. The file is required to execute (fail closed), recorded in
| environment.json with its SHA-256, and compared with what the harness did read; a disagreement is recorded as a discrepancy, never silently resolved.
*/
import { createHash } from "node:crypto";
import type { RedisMeta } from "./redis-meta";

export const PERSISTENCE = ["aof", "rdb", "aof+rdb", "none"] as const;
export const HA_TOPOLOGY = ["single", "replica", "sentinel", "cluster", "provider-managed"] as const;

export interface OperatorEvidence {
	environmentLabel: string;
	attestedBy: string;
	attestedAt: string;
	redis: { provider: string; persistence: (typeof PERSISTENCE)[number]; haTopology: (typeof HA_TOPOLOGY)[number]; instanceMemoryMb: number; maxmemoryBytes?: number; maxmemoryPolicy?: string; version?: string };
	worker: { image: string; cpuLimit: string; memoryLimitMb: number; replicas: number; rollingSurge: number };
}

const str = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
const pos = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
const nonNeg = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;

export function validateOperatorEvidence(raw: unknown, targetLabel: string): { evidence: OperatorEvidence | null; problems: string[] } {
	const p: string[] = [];
	const e = raw as Partial<OperatorEvidence> | null;
	if (!e || typeof e !== "object") return { evidence: null, problems: ["operator evidence is not an object"] };
	if ((e as { _example?: unknown })._example) p.push("operator evidence is the shipped example (\"_example\"); the operator must fill in real values and remove that flag");
	if (e.environmentLabel !== targetLabel) p.push(`environmentLabel must equal the run's targetLabel "${targetLabel}"`);
	if (!str(e.attestedBy)) p.push("attestedBy is required");
	if (!str(e.attestedAt) || Number.isNaN(Date.parse(e.attestedAt))) p.push("attestedAt must be an ISO date");
	const r = e.redis;
	if (!str(r?.provider)) p.push("redis.provider is required");
	if (!(PERSISTENCE as readonly string[]).includes(r?.persistence as string)) p.push(`redis.persistence must be one of ${PERSISTENCE.join(", ")}`);
	if (!(HA_TOPOLOGY as readonly string[]).includes(r?.haTopology as string)) p.push(`redis.haTopology must be one of ${HA_TOPOLOGY.join(", ")}`);
	if (!pos(r?.instanceMemoryMb)) p.push("redis.instanceMemoryMb must be a positive number");
	if (r?.maxmemoryBytes !== undefined && !nonNeg(r.maxmemoryBytes)) p.push("redis.maxmemoryBytes, when given, must be a whole number (0 means no limit)");
	const w = e.worker;
	if (!str(w?.image)) p.push("worker.image is required (tag or digest of the measured image)");
	if (!str(w?.cpuLimit)) p.push("worker.cpuLimit is required");
	if (!pos(w?.memoryLimitMb)) p.push("worker.memoryLimitMb must be a positive number");
	if (!nonNeg(w?.replicas) || !nonNeg(w?.rollingSurge)) p.push("worker.replicas and worker.rollingSurge must be whole numbers");
	return { evidence: p.length ? null : (e as OperatorEvidence), problems: p };
}

export const evidenceHash = (text: string): string => createHash("sha256").update(text).digest("hex");

/** Disagreements between operator evidence and what the harness read. Unreadable values cannot disagree and are not reported here. */
export function compareEvidence(ev: OperatorEvidence, meta: RedisMeta): string[] {
	const d: string[] = [];
	if (meta.maxmemoryBytes.status === "ok" && ev.redis.maxmemoryBytes !== undefined && meta.maxmemoryBytes.value !== ev.redis.maxmemoryBytes) d.push(`maxmemory: operator says ${ev.redis.maxmemoryBytes}, harness read ${meta.maxmemoryBytes.value}`);
	if (meta.maxmemoryPolicy.status === "ok" && ev.redis.maxmemoryPolicy && meta.maxmemoryPolicy.value !== ev.redis.maxmemoryPolicy) d.push(`maxmemory-policy: operator says ${ev.redis.maxmemoryPolicy}, harness read ${meta.maxmemoryPolicy.value}`);
	if (meta.version.status === "ok" && ev.redis.version && !meta.version.value.startsWith(ev.redis.version)) d.push(`redis version: operator says ${ev.redis.version}, harness read ${meta.version.value}`);
	if (meta.maxmemoryPolicy.status === "ok" && meta.maxmemoryPolicy.value !== "noeviction") d.push(`maxmemory-policy is ${meta.maxmemoryPolicy.value}; BullMQ requires noeviction`);
	return d;
}

/** A reason to refuse the run, only when the LIVE policy was read and is not noeviction. An unreadable policy is not a safe value and not a confirmed unsafe one: it stays tri-state and the operator evidence remains required. */
export function evictionBlock(meta: Pick<RedisMeta, "maxmemoryPolicy">): string | null {
	const p = meta.maxmemoryPolicy;
	if (p.status !== "ok") return null;
	return p.value.trim().toLowerCase() === "noeviction" ? null : `Redis maxmemory-policy is "${p.value}" (read from ${p.source}); BullMQ requires "noeviction", so no queue or worker is started`;
}
