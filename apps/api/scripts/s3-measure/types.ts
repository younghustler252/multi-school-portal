export type ImageMode = "none" | "branding" | "branding_photos";
export type BrowserState = "cold" | "warm";

export interface TargetSpec {
	id: string;
	cards: number;
	imageMode: ImageMode;
	schoolId: string;
	tenantSchema: string;
	termId: string;
	classId: string;
	template?: string;
	include: "published" | "all";
}

export interface PlanSpec {
	coldRuns: number;
	warmupRuns: number;
	warmRuns: number;
	soakMinutes: number;
	soakCards: number;
	killCaseRuns: number;
	includeHeadroom: boolean;
}

export interface AbortSpec {
	maxRssMb: number;
	maxEventLoopLagP99Ms: number;
	maxConsecutiveFailures: number;
	maxTotalMinutes: number;
	maxDbConnections: number;
	maxRedisUsedMb: number;
}

export interface HarnessConfig {
	_example?: boolean;
	targetLabel: string;
	expectedHosts: { redis: string; postgres: string; storage: string };
	forbiddenHosts: string[];
	targets: TargetSpec[];
	plan?: Partial<PlanSpec>;
	abort: AbortSpec;
	limits?: { workerMemoryLimitMb?: number };
	baseline?: Record<string, { p95Ms: number }>;
	/** Operator-stated facts copied into environment.json. No secrets. */
	operatorEvidence?: import("./metadata").OperatorEvidence;
}

export interface PhaseTimings {
	gatherPlanMs: number;
	cacheReadMs: number;
	renderMs: number;
	cacheWriteMs: number;
	cacheEvictMs: number;
	pdfBytes: number;
	rendered: boolean;
}

export interface JobResult {
	startedAtMs: number;
	finishedAtMs: number;
	attemptsMade: number;
	phases: PhaseTimings;
}

/** Measured inside the render worker process. cgroup figures cover the whole container; CPU figures exclude Chromium. */
export interface ProcessMetrics {
	workerPid: number;
	workerRssPeakMb: number;
	chromiumRssPeakMb: number;
	otherChildRssPeakMb: number;
	rssPeakMb: number;
	workerCpuUserMs: number;
	workerCpuSystemMs: number;
	cgroupThrottledMs: number | null;
	cgroupThrottledPeriods: number | null;
	workerEventLoopP50Ms: number;
	workerEventLoopP99Ms: number;
	workerEventLoopMaxMs: number;
}

export interface InfraMetrics {
	redisUsedPeakMb: number | null;
	redisPingP99Ms: number | null;
	dbConnectionsPeak: number | null;
	dbActivePeak: number | null;
}

export type RunMetrics = ProcessMetrics & InfraMetrics;

export interface RunRecord {
	kind: "cold" | "warm" | "warmup" | "soak";
	targetId: string;
	cards: number;
	imageMode: ImageMode;
	browser: BrowserState;
	index: number;
	ok: boolean;
	error?: string;
	enqueuedAtMs: number;
	cacheReadableAtMs: number | null;
	e2eMs: number | null;
	queueWaitMs: number | null;
	jobMs: number | null;
	phases: PhaseTimings | null;
	/** null when the worker process could not report. */
	metrics: RunMetrics | null;
}

export interface KillTransition { atMs: number; event: string; pid: number | null }

export interface KillCaseRecord {
	kind: "kill";
	targetId: string;
	index: number;
	/** true only when the kill was proven to hit an actively processing job and the reclaim was observed. */
	ok: boolean;
	problems: string[];
	victimPid: number | null;
	replacementPid: number | null;
	transitions: KillTransition[];
	killedAtMs: number | null;
	recoveredAtMs: number | null;
	recoveryMs: number | null;
	finalState: string;
	attemptsMade: number | null;
	failedReason: string | null;
	cacheReadable: boolean;
	/** What the killed worker left behind (Chromium runs in its own process group and outlives it) and whether it was removed. */
	cleanup: import("./process-tree").CleanupReport | null;
}
