/*
|--------------------------------------------------------------------------
| REPORT PDF CONTROLS (R2.4 W4, S3-A individual documents and S3-B class and multi-class exports)
| Every numeric bound is CONFIGURABLE and has NO built-in value: the owner has not approved production numbers (D6) and none is derived from school counts.
| Outside production an unset bound simply means "not limited" (tests, development). In production a missing, malformed or inconsistent bound makes
| startup fail (assertReportPdfControls), and multi-class dispatch additionally needs an explicit production authorization flag.
| Fixed owner decisions (Issue #177): temporary artifacts live 24 h after their terminal state, download URLs last at most 15 minutes.
|--------------------------------------------------------------------------
*/
export const ARTIFACT_RETENTION_MS = 24 * 60 * 60 * 1000;
export const MAX_DOWNLOAD_URL_SECONDS = 15 * 60;

export interface ReportPdfControls {
	documentMaxQueuedPerSchool: number | null;     // S3-A: individual documents waiting
	documentMaxActivePerSchool: number | null;     // S3-A: individual documents rendering at once
	documentRequestsPerWindow: number | null;      // S3-A: new document requests allowed per window
	documentWindowSeconds: number | null;
	documentMaxAttempts: number | null;            // total render attempts before a document is 'failed'
	classMaxCards: number | null;                  // S3-B: cards in one class PDF
	exportMaxClasses: number | null;               // S3-B: classes in one export request
	exportMaxActivePerSchool: number | null;       // S3-B: exports running at once per school
	exportMaxQueuedPerSchool: number | null;       // S3-B: exports waiting per school
	exportMaxItemAttempts: number | null;
	dispatchEnabled: boolean;                      // multi-class fan-out stays off until its gates pass
	dispatchProductionAuthorized: boolean;
}

export const CONTROL_ENV: Record<Exclude<keyof ReportPdfControls, "dispatchEnabled" | "dispatchProductionAuthorized">, string> = {
	documentMaxQueuedPerSchool: "REPORT_DOCUMENT_MAX_QUEUED_PER_SCHOOL",
	documentMaxActivePerSchool: "REPORT_DOCUMENT_MAX_ACTIVE_PER_SCHOOL",
	documentRequestsPerWindow: "REPORT_DOCUMENT_REQUESTS_PER_WINDOW",
	documentWindowSeconds: "REPORT_DOCUMENT_WINDOW_SECONDS",
	documentMaxAttempts: "REPORT_DOCUMENT_MAX_ATTEMPTS",
	classMaxCards: "REPORT_CLASS_MAX_CARDS",
	exportMaxClasses: "REPORT_EXPORT_MAX_CLASSES",
	exportMaxActivePerSchool: "REPORT_EXPORT_MAX_ACTIVE_PER_SCHOOL",
	exportMaxQueuedPerSchool: "REPORT_EXPORT_MAX_QUEUED_PER_SCHOOL",
	exportMaxItemAttempts: "REPORT_EXPORT_MAX_ITEM_ATTEMPTS",
};
export const DISPATCH_ENV = "REPORT_EXPORT_DISPATCH_ENABLED";
export const DISPATCH_PROD_ENV = "REPORT_EXPORT_DISPATCH_PRODUCTION_AUTHORIZED";

export class ReportPdfControlsError extends Error { constructor(message: string) { super(message); this.name = "ReportPdfControlsError"; } }

/** Blank counts as unset. A value that is not a positive whole number is refused loudly, never ignored. */
export function loadReportPdfControls(env: NodeJS.ProcessEnv = process.env): ReportPdfControls {
	const out: Record<string, number | boolean | null> = {};
	for (const [key, name] of Object.entries(CONTROL_ENV)) {
		const raw = env[name];
		if (raw === undefined || raw.trim() === "") { out[key] = null; continue; }
		const n = Number(raw);
		if (!Number.isInteger(n) || n < 1) throw new ReportPdfControlsError(`${name} must be a positive whole number, got "${raw}"`);
		out[key] = n;
	}
	out.dispatchEnabled = env[DISPATCH_ENV] === "true";
	out.dispatchProductionAuthorized = env[DISPATCH_PROD_ENV] === "true";
	return out as unknown as ReportPdfControls;
}

/** Production fails closed: every bound present, consistent, and dispatch only with its explicit authorization. */
export function assertReportPdfControls(c: ReportPdfControls, production: boolean): void {
	const problems: string[] = [];
	if (c.documentRequestsPerWindow !== null && c.documentWindowSeconds === null) problems.push(`${CONTROL_ENV.documentWindowSeconds} is required with ${CONTROL_ENV.documentRequestsPerWindow}`);
	if (c.exportMaxActivePerSchool !== null && c.exportMaxQueuedPerSchool === null) problems.push(`${CONTROL_ENV.exportMaxQueuedPerSchool} is required with ${CONTROL_ENV.exportMaxActivePerSchool}`);
	if (production) {
		for (const [key, name] of Object.entries(CONTROL_ENV)) if ((c as unknown as Record<string, number | null>)[key] === null) problems.push(`${name} is not set`);
		if (c.dispatchEnabled && !c.dispatchProductionAuthorized) problems.push(`${DISPATCH_ENV}=true needs ${DISPATCH_PROD_ENV}=true (owner authorization after the acceptance gates)`);
	}
	if (problems.length) throw new ReportPdfControlsError(`Report PDF controls are not valid for ${production ? "production" : "this environment"}: ${problems.join("; ")}`);
}

let cached: ReportPdfControls | null = null;
/** The process-wide controls, read once. Production startup calls assertReportPdfControls on them (server and worker entry points). */
export function reportPdfControls(env: NodeJS.ProcessEnv = process.env): ReportPdfControls {
	if (env === process.env) { cached ??= loadReportPdfControls(env); return cached; }
	return loadReportPdfControls(env);
}
export function resetReportPdfControlsForTests(): void { cached = null; }
