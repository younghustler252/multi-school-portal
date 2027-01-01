import * as Sentry from "@sentry/node";
import { prisma } from "../database/prisma/prisma.client";
import { TenantContext } from "../database/prisma/tenant.context";
import { container } from "../../container";
import { getExportDispatcher } from "./export-dispatch";
import { jobResources, type JobResourceRegistry } from "./lifecycle/resource-registry";
import { reportPdfControls } from "../../modules/report-cards/services/report-pdf-controls";
import type { ReportExportService } from "../../modules/report-cards/services/report-export.service";
import type { ReportDocumentService } from "../../modules/report-cards/services/report-document.service";

/*
| EXPORT RUNNER (W5). Takes class jobs from the fair dispatcher one at a time and renders them inside the school's own database context. It is started ONLY when the controls say
| dispatch is enabled (REPORT_EXPORT_DISPATCH_ENABLED, plus the production authorization flag in production), so with the defaults nothing here runs.
| A maintenance loop expires old export artifacts (24 h after the terminal state), hands unattended class jobs back to the dispatcher and re-queues unattended document requests.
| Lease lengths are generous protection against a crashed worker, not capacity limits.
| It is not a BullMQ Worker, so it registers itself as a loop with the job resource registry (R0.7): shutdown stops it, drains the item it is rendering and only then closes Redis and the databases.
*/
const NAME = "report-card-export";
const LEASE_MS = Number(process.env.REPORT_EXPORT_LEASE_MS ?? 10 * 60 * 1000) || 10 * 60 * 1000;
const IDLE_MS = 1000;
const MAINTENANCE_MS = Number(process.env.REPORT_PDF_MAINTENANCE_MS ?? 60_000) || 60_000;
const SWEEP_LIMIT = 100;

export function startReportExportRunner(registry: JobResourceRegistry = jobResources): void {
	const controls = reportPdfControls();
	if (!controls.dispatchEnabled) return;
	const dispatcher = getExportDispatcher();
	let stopped = false;
	let wake: () => void = () => undefined;
	let maintenance: Promise<void> | null = null;

	const step = async (): Promise<boolean> => {
		let job;
		try { job = await dispatcher.next(Date.now(), LEASE_MS, controls.exportMaxActivePerSchool); }
		catch (e) { console.error("❌ Export dispatch failed:", (e as Error).message); return false; }
		if (!job) return false;
		const taken = job;
		try { await TenantContext.run({ tenantSchema: taken.tenantSchema, schoolId: taken.schoolId }, () => container.createScope().resolve<ReportExportService>("reportExportService").runItem(taken, LEASE_MS)); }
		catch (e) { Sentry.captureException(e, { extra: { exportId: taken.exportId } }); }
		finally { await dispatcher.ack(taken).catch(() => undefined); }
		return true;
	};
	const loop = async () => {
		while (!stopped) {
			const worked = await registry.runTracked(NAME, "export-item", step);
			if (!worked && !stopped) await new Promise<void>(r => { const t = setTimeout(r, IDLE_MS); wake = () => { clearTimeout(t); r(); }; });
		}
	};
	const maintain = async () => {
		const schools = await prisma.school.findMany({ where: { schemaProvisionedAt: { not: null }, isActive: true }, select: { id: true, schemaName: true } });
		for (const s of schools) {
			if (stopped) return;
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

	const running = loop();
	const timer = setInterval(() => {
		if (stopped || maintenance) return;
		maintenance = registry.runTracked(NAME, "maintenance", maintain)
			.catch(e => console.error("❌ Report PDF maintenance failed:", (e as Error).message))
			.finally(() => { maintenance = null; });
	}, MAINTENANCE_MS);

	registry.registerLoop(NAME, {
		stop: () => { stopped = true; clearInterval(timer); wake(); },
		done: running.then(() => maintenance ?? undefined),
	});
}
