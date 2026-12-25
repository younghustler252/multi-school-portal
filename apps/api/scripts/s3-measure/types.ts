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

export interface RunMetrics {
	workerRssPeakMb: number;
	chromiumRssPeakMb: number;
	rssPeakMb: number;
	cpuUserMs: number;
	cpuSystemMs: number;
	cgroupThrottledMs: number | null;
	cgroupThrottledPeriods: number | null;
	eventLoopP50Ms: number;
	eventLoopP99Ms: number;
	eventLoopMaxMs: number;
	redisUsedPeakMb: number | null;
	redisPingP99Ms: number | null;
	dbConnectionsPeak: number | null;
	dbActivePeak: number | null;
}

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
	metrics: RunMetrics;
}

export interface KillCaseRecord {
	kind: "kill";
	targetId: string;
	index: number;
	killedAtMs: number;
	recoveredAtMs: number | null;
	recoveryMs: number | null;
	finalState: string;
	attemptsMade: number | null;
	failedReason: string | null;
	cacheReadable: boolean;
}
