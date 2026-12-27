import { createHash } from "node:crypto";
import { OPERATOR_EVIDENCE_KEYS } from "./metadata";
import { SERVICES, parseTrustedPolicy, type TargetIdentity } from "./target";
import type { AbortSpec, HarnessConfig, PlanSpec, TargetSpec } from "./types";

/*
| Staging-only measurement harness (R2.4 S3 preparation). These are protocol bounds for the harness itself (how much load a measurement run may
| apply), NOT class-PDF production limits: they are not defaults for, and do not approve, any D-1..D-7 value.
*/
export const PLAN_DEFAULTS: Readonly<PlanSpec> = Object.freeze({ coldRuns: 10, warmupRuns: 3, warmRuns: 30, soakMinutes: 30, soakCards: 60, killCaseRuns: 3, includeHeadroom: false });
export const PLAN_MAXIMA: Readonly<Omit<PlanSpec, "includeHeadroom" | "soakCards">> = Object.freeze({ coldRuns: 20, warmupRuns: 10, warmRuns: 60, soakMinutes: 60, killCaseRuns: 5 });
export const MAX_CARDS_PER_TARGET = 150;
export const MATRIX_CARDS = [20, 40, 60, 100, 150] as const;
export const IMAGE_MODES = ["none", "branding", "branding_photos"] as const;
export const MAX_IN_FLIGHT_JOBS = 1;

export class HarnessConfigError extends Error {
	constructor(readonly problems: string[]) { super(`Harness refused:\n- ${problems.join("\n- ")}`); }
}

const UUIDISH = /^[0-9a-zA-Z-]{8,64}$/;
const SCHEMA = /^[A-Za-z0-9_]+$/;
const positive = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
const whole = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 1;

export function validateConfig(raw: unknown): { config: HarnessConfig; plan: PlanSpec } {
	const problems: string[] = [];
	const c = raw as Partial<HarnessConfig> | null;
	if (!c || typeof c !== "object") throw new HarnessConfigError(["config is not an object"]);
	if (c._example === true) problems.push("config is the shipped example (\"_example\": true); copy it, fill in real STAGING values and remove that flag");
	if (typeof c.targetLabel !== "string" || !/staging/i.test(c.targetLabel)) problems.push("targetLabel must be a string containing \"staging\"");
	for (const k of ["redis", "postgres", "storage"] as const) if (typeof c.expectedHosts?.[k] !== "string" || !c.expectedHosts[k]) problems.push(`expectedHosts.${k} is required`);
	if (!Array.isArray(c.forbiddenHosts) || !c.forbiddenHosts.length || c.forbiddenHosts.some(h => typeof h !== "string" || !h)) problems.push("forbiddenHosts must list at least one production host name to refuse");

	const abort = c.abort as Partial<AbortSpec> | undefined;
	for (const k of ["maxRssMb", "maxEventLoopLagP99Ms", "maxConsecutiveFailures", "maxTotalMinutes", "maxDbConnections", "maxRedisUsedMb"] as const) {
		if (!positive(abort?.[k])) problems.push(`abort.${k} is required and must be a positive number (there is no default)`);
	}

	const plan: PlanSpec = { ...PLAN_DEFAULTS, ...(c.plan ?? {}) };
	for (const k of Object.keys(PLAN_MAXIMA) as Array<keyof typeof PLAN_MAXIMA>) {
		if (!whole(plan[k]) && !(k === "warmupRuns" && plan[k] === 0)) problems.push(`plan.${k} must be a whole number`);
		else if (plan[k] > PLAN_MAXIMA[k]) problems.push(`plan.${k} is ${plan[k]}, above the harness maximum ${PLAN_MAXIMA[k]}`);
	}
	if (!whole(plan.soakCards) || plan.soakCards > MAX_CARDS_PER_TARGET) problems.push("plan.soakCards must be a whole number within the matrix");
	if (typeof plan.includeHeadroom !== "boolean") problems.push("plan.includeHeadroom must be true or false");

	const evidence = c.operatorEvidence as Record<string, unknown> | undefined;
	if (evidence !== undefined) {
		if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) problems.push("operatorEvidence must be an object");
		else for (const [k, v] of Object.entries(evidence)) {
			if (!(OPERATOR_EVIDENCE_KEYS as readonly string[]).includes(k)) problems.push(`operatorEvidence.${k} is not a known field (${OPERATOR_EVIDENCE_KEYS.join(", ")})`);
			else if (typeof v !== "string" || !v.trim() || v.length > 500) problems.push(`operatorEvidence.${k} must be text of 1-500 characters`);
		}
	}

	const targets = Array.isArray(c.targets) ? c.targets : [];
	if (!targets.length) problems.push("targets must list at least one class");
	const ids = new Set<string>();
	targets.forEach((t: TargetSpec, i) => {
		const at = `targets[${i}]`;
		if (!t || typeof t.id !== "string" || !/^[A-Za-z0-9_-]{1,40}$/.test(t.id)) return void problems.push(`${at}.id must be 1-40 letters, digits, - or _`);
		if (ids.has(t.id)) problems.push(`${at}.id "${t.id}" is duplicated`);
		ids.add(t.id);
		if (!(MATRIX_CARDS as readonly number[]).includes(t.cards)) problems.push(`${at}.cards must be one of ${MATRIX_CARDS.join("/")}`);
		if (!(IMAGE_MODES as readonly string[]).includes(t.imageMode)) problems.push(`${at}.imageMode must be one of ${IMAGE_MODES.join("/")}`);
		if (!UUIDISH.test(t.schoolId ?? "") || !UUIDISH.test(t.termId ?? "") || !UUIDISH.test(t.classId ?? "")) problems.push(`${at} schoolId, termId and classId must be identifiers`);
		if (!SCHEMA.test(t.tenantSchema ?? "")) problems.push(`${at}.tenantSchema must be letters, digits and _ only`);
		if (t.include !== "published" && t.include !== "all") problems.push(`${at}.include must be "published" or "all"`);
	});
	if (problems.length) throw new HarnessConfigError(problems);
	return { config: c as HarnessConfig, plan };
}

export interface ActualTarget { redis: TargetIdentity; postgres: TargetIdentity; storage: TargetIdentity; nodeEnv: string | undefined; stagingOnlyAck: string | undefined }
export interface TrustedInput { allowlist: string | undefined; denylist: string | undefined }

/**
 * The target-environment gate. Every reason is collected so the operator sees all of them. The run config only DECLARES the target; it is
 * checked against it, but permission comes from the trusted allowlist and denylist, which the run config cannot change.
 */
export function evaluateGate(config: HarnessConfig, actual: ActualTarget, confirmLabel: string | undefined, trusted: TrustedInput): string[] {
	const why: string[] = [];
	const lower = (s: string) => s.trim().toLowerCase();
	const nodeEnv = lower(actual.nodeEnv ?? "");
	if (!nodeEnv) why.push("NODE_ENV is not set, so the environment cannot be identified");
	else if (nodeEnv === "production") why.push("NODE_ENV is production");
	if (actual.stagingOnlyAck !== "1") why.push("S3H_STAGING_ONLY=1 is not set (explicit operator acknowledgement that the target is staging)");
	if (!confirmLabel || confirmLabel !== config.targetLabel) why.push(`--confirm-target must equal the config targetLabel "${config.targetLabel}"`);

	const { policy, problems } = parseTrustedPolicy(trusted.allowlist, trusted.denylist);
	why.push(...problems);
	const forbidden = new Set(config.forbiddenHosts.map(lower));
	const denied = new Set((policy?.deny ?? []).map(lower));
	const names = { redis: "Redis", postgres: "PostgreSQL", storage: "storage" } as const;
	for (const service of SERVICES) {
		const what = names[service], got = actual[service], want = config.expectedHosts[service];
		if (!got.id) { why.push(`${what} target cannot be identified from the environment`); continue; }
		if (got.host !== lower(want)) why.push(`${what} host is "${got.host}" but the config declares "${want}"`);
		if (forbidden.has(got.host)) why.push(`${what} host "${got.host}" is listed as a production host`);
		if (denied.has(got.host) || denied.has(lower(got.id))) why.push(`${what} target "${got.id}" is on the trusted production denylist`);
		if (policy && !policy.allow[service].includes(got.id)) why.push(`${what} target "${got.id}" is not on the trusted staging allowlist`);
	}
	return why;
}

export function configHash(config: HarnessConfig): string {
	return createHash("sha256").update(JSON.stringify(config)).digest("hex").slice(0, 16);
}

export type Step =
	| { type: "cold" | "warm" | "warmup"; target: TargetSpec; index: number }
	| { type: "soak"; target: TargetSpec }
	| { type: "kill"; target: TargetSpec; index: number };

/** The ordered, bounded list of jobs one run will perform. Sequential; never more than MAX_IN_FLIGHT_JOBS in flight. */
export function expandPlan(config: HarnessConfig, plan: PlanSpec): Step[] {
	const steps: Step[] = [];
	const eligible = config.targets.filter(t => t.cards < 150 || plan.includeHeadroom);
	for (const target of eligible) {
		for (let i = 0; i < plan.coldRuns; i++) steps.push({ type: "cold", target, index: i });
		for (let i = 0; i < plan.warmupRuns; i++) steps.push({ type: "warmup", target, index: i });
		for (let i = 0; i < plan.warmRuns; i++) steps.push({ type: "warm", target, index: i });
	}
	const soak = eligible.find(t => t.cards === plan.soakCards && t.imageMode === "branding_photos") ?? eligible.find(t => t.cards === plan.soakCards);
	if (soak && plan.soakMinutes > 0) steps.push({ type: "soak", target: soak });
	if (soak && plan.killCaseRuns > 0) for (let i = 0; i < plan.killCaseRuns; i++) steps.push({ type: "kill", target: soak, index: i });
	return steps;
}

export interface AbortState { rssMb: number; eventLoopP99Ms: number; consecutiveFailures: number; elapsedMinutes: number; redisUsedMb: number | null; dbConnections: number | null }

export function evaluateAbort(a: AbortSpec, s: AbortState): string | null {
	if (s.rssMb > a.maxRssMb) return `worker plus Chromium RSS ${s.rssMb.toFixed(0)} MB exceeded ${a.maxRssMb} MB`;
	if (s.eventLoopP99Ms > a.maxEventLoopLagP99Ms) return `event-loop lag p99 ${s.eventLoopP99Ms.toFixed(0)} ms exceeded ${a.maxEventLoopLagP99Ms} ms`;
	if (s.consecutiveFailures >= a.maxConsecutiveFailures) return `${s.consecutiveFailures} consecutive failed jobs`;
	if (s.elapsedMinutes > a.maxTotalMinutes) return `elapsed ${s.elapsedMinutes.toFixed(1)} min exceeded ${a.maxTotalMinutes} min`;
	if (s.redisUsedMb !== null && s.redisUsedMb > a.maxRedisUsedMb) return `Redis used memory ${s.redisUsedMb.toFixed(0)} MB exceeded ${a.maxRedisUsedMb} MB`;
	if (s.dbConnections !== null && s.dbConnections > a.maxDbConnections) return `database connections ${s.dbConnections} exceeded ${a.maxDbConnections}`;
	return null;
}
