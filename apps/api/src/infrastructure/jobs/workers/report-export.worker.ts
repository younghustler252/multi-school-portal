import * as Sentry from "@sentry/node";
import { prisma } from "../../database/prisma/prisma.client";
import { TenantContext } from "../../database/prisma/tenant.context";
import { container } from "../../../container";
import { getExportDispatcher } from "../export-dispatch";
import { reportPdfControls } from "../../../modules/report-cards/services/report-pdf-controls";
import type { ReportExportService } from "../../../modules/report-cards/services/report-export.service";
import type { ReportDocumentService } from "../../../modules/report-cards/services/report-document.service";

/*
| EXPORT WORKER (W5). Takes class jobs from the fair dispatcher one at a time and renders them inside the school's own database context. It is started ONLY when the controls say
| dispatch is enabled (REPORT_EXPORT_DISPATCH_ENABLED, plus the production authorization flag in production), so with the defaults nothing here runs.
| A maintenance loop expires old export artifacts (24 h after the terminal state), hands unattended class jobs back to the dispatcher and re-queues unattended document requests.
| Lease lengths are generous protection against a crashed worker, not capacity limits.
*/
const LEASE_MS = Number(process.env.REPORT_EXPORT_LEASE_MS ?? 10 * 60 * 1000) || 10 * 60 * 1000;
const IDLE_MS = 1000;
const MAINTENANCE_MS = Number(process.env.REPORT_PDF_MAINTENANCE_MS ?? 60_000) || 60_000;
const SWEEP_LIMIT = 100;

export function startReportExportWorker(): () => void {
	const controls = reportPdfControls();
	if (!controls.dispatchEnabled) return () => undefined;
	const dispatcher = getExportDispatcher();
	let stopped = false;
	const loop = async () => {
		while (!stopped) {
			let job = null;
			try { job = await dispatcher.next(Date.now(), LEASE_MS, controls.exportMaxActivePerSchool); } catch (e) { console.error("❌ Export dispatch failed:", (e as Error).message); }
			if (!job) { await new Promise(r => setTimeout(r, IDLE_MS)); continue; }
			try { await TenantContext.run({ tenantSchema: job.tenantSchema, schoolId: job.schoolId }, () => container.createScope().resolve<ReportExportService>("reportExportService").runItem(job!, LEASE_MS)); }
			catch (e) { Sentry.captureException(e, { extra: { exportId: job.exportId } }); }
			finally { await dispatcher.ack(job).catch(() => undefined); }
		}
	};
	const maintain = async () => {
		const schools = await prisma.school.findMany({ where: { schemaProvisionedAt: { not: null }, isActive: true }, select: { id: true, schemaName: true } });
		for (const s of schools) {
			if (!s.schemaName) continue;
			try {
				await TenantContext.run({ tenantSchema: s.schemaName, schoolId: s.id }, async () => {
					const scope = container.createScope();
					await scope.resolve<ReportExportService>("reportExportService").sweep(s.id, s.schemaName!, LEASE_MS, SWEEP_LIMIT);
					await scope.resolve<ReportDocumentService>("reportDocumentService").sweep(s.id, s.schemaName!, 10 * 60 * 1000, SWEEP_LIMIT);
				});
			} catch (e) { console.error("❌ Report PDF maintenance failed for a school:", (e as Error).message); }
		}
	};
	void loop();
	const timer = setInterval(() => { void maintain().catch(e => console.error("❌ Report PDF maintenance failed:", (e as Error).message)); }, MAINTENANCE_MS);
	return () => { stopped = true; clearInterval(timer); };
}
