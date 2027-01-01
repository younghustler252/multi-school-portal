import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CONTROL_ENV, DISPATCH_ENV, DISPATCH_PROD_ENV, assertReportPdfControls, loadReportPdfControls } from "../../src/modules/report-cards/services/report-pdf-controls";
import { reportPdfMetrics } from "../../src/modules/report-cards/services/report-pdf-metrics";

const allSet = (): NodeJS.ProcessEnv => Object.fromEntries(Object.values(CONTROL_ENV).map(name => [name, "3"]));

describe("report PDF controls", () => {
	it("has no built-in numeric value: unset means unlimited outside production", () => {
		const c = loadReportPdfControls({});
		assert.equal(c.documentMaxQueuedPerSchool, null);
		assert.equal(c.exportMaxClasses, null);
		assert.equal(c.dispatchEnabled, false);
		assertReportPdfControls(c, false);
	});
	it("treats blank as unset and refuses malformed values", () => {
		assert.equal(loadReportPdfControls({ [CONTROL_ENV.classMaxCards]: "  " }).classMaxCards, null);
		for (const bad of ["0", "-1", "1.5", "abc"]) assert.throws(() => loadReportPdfControls({ [CONTROL_ENV.classMaxCards]: bad }), /positive whole number/);
	});
	it("production fails closed when any bound is missing", () => {
		assert.throws(() => assertReportPdfControls(loadReportPdfControls({}), true), /is not set/);
		const env = allSet(); delete env[CONTROL_ENV.exportMaxClasses];
		assert.throws(() => assertReportPdfControls(loadReportPdfControls(env), true), /REPORT_EXPORT_MAX_CLASSES/);
		assertReportPdfControls(loadReportPdfControls(allSet()), true);
	});
	it("a rate needs its window, and active caps need queue caps", () => {
		assert.throws(() => assertReportPdfControls(loadReportPdfControls({ [CONTROL_ENV.documentRequestsPerWindow]: "5" }), false), /WINDOW_SECONDS/);
		assert.throws(() => assertReportPdfControls(loadReportPdfControls({ [CONTROL_ENV.exportMaxActivePerSchool]: "2" }), false), /MAX_QUEUED/);
	});
	it("dispatch in production needs the explicit authorization flag", () => {
		assert.throws(() => assertReportPdfControls(loadReportPdfControls({ ...allSet(), [DISPATCH_ENV]: "true" }), true), /owner authorization/);
		assertReportPdfControls(loadReportPdfControls({ ...allSet(), [DISPATCH_ENV]: "true", [DISPATCH_PROD_ENV]: "true" }), true);
	});
	it("metrics keep only allow-listed label values", () => {
		reportPdfMetrics.reset();
		reportPdfMetrics.inc("report_pdf_requests", { kind: "class", outcome: "rejected", reason: "student-123-secret" });
		assert.ok(!JSON.stringify(reportPdfMetrics.snapshot()).includes("student-123"));
	});
});
