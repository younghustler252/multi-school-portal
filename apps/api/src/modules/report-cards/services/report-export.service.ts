import { createHash } from "node:crypto";
import * as Sentry from "@sentry/node";
import type { Access } from "../../../foundation/access.service";
import { AppError, NotFoundError } from "../../../shared/errors/domain.errors";
import type { ReportExportItemRow, ReportExportRow, ReportExportsRepository } from "../repositories/report-exports.repository";
import type { ReportCardsRepository } from "../repositories/report-cards.repository";
import type { ReportCardRevisionsRepository } from "../repositories/report-card-revisions.repository";
import type { ReportSnapshotsRepository } from "../repositories/report-snapshots.repository";
import type { ReportCardRenderer } from "./report-card-renderer.service";
import { loadClassPdfItems } from "./class-pdf-items";
import { buildZip } from "./zip-store";
import { ARTIFACT_RETENTION_MS, MAX_DOWNLOAD_URL_SECONDS, ReportPdfControls, reportPdfControls } from "./report-pdf-controls";
import { reportPdfMetrics } from "./report-pdf-metrics";
import type { ExportDispatcher, ExportJob } from "./export-dispatcher";

export const EXPORT_PERMISSION = "report_cards.export";
export interface ExportStorePort { put(path: string, bytes: Buffer, mimetype: string): Promise<void>; get(path: string): Promise<Buffer | null>; remove(paths: string[]): Promise<void>; list(folder: string): Promise<string[]>; signedUrl(path: string, filename: string, seconds: number): Promise<string> }
export interface ExportDispatchPort { enqueue: ExportDispatcher["enqueue"] }
interface Deps {
	reportExportsRepository: ReportExportsRepository; reportCardsRepository: ReportCardsRepository; reportCardRevisionsRepository: ReportCardRevisionsRepository; reportSnapshotsRepository: ReportSnapshotsRepository;
	reportCardRenderer: ReportCardRenderer; exportStore: ExportStorePort; exportDispatch: ExportDispatchPort; controls?: ReportPdfControls; classItems?: typeof loadClassPdfItems;
}
/** Why a class failed. Fixed codes only: never error text, which could carry content. */
export type ExportFailureReason = "render_failed" | "class_too_large";
const reasonOf = (i: ReportExportItemRow): ExportFailureReason | null => (i.state === "failed" ? (i.lastError === "class_too_large" ? "class_too_large" : "render_failed") : null);

export interface ExportView {
	id: string; state: ReportExportRow["state"]; termId: string; scopeAll: boolean; requestedAt: Date; expiresAt: Date | null; complete: boolean;
	classes: Array<{ classId: string; className: string; state: ReportExportItemRow["state"]; cardCount: number; reason: ExportFailureReason | null }>;
}

const notFound = () => new NotFoundError("Export");
/** One PDF name per claim, so a worker whose lease lapsed can never overwrite the PDF of the attempt that replaced it. */
export const itemObjectKey = (schoolId: string, exportId: string, itemId: string, attempt: number) => `${exportFolder(schoolId, exportId)}/${itemId}-a${attempt}.pdf`;
export const exportFolder = (schoolId: string, exportId: string) => `schools/${schoolId}/report-cards/exports/${exportId}`;
/** One ZIP name per set of class results, so finalisers working from different results can never overwrite each other. */
export const zipObjectKey = (schoolId: string, exportId: string, generation: string) => `${exportFolder(schoolId, exportId)}/export-${generation}.zip`;
/** `attempts` only ever grows, so a generation that has been left behind (retry, re-render) never comes back. */
const generationOf = (items: ReportExportItemRow[]) => sha(Buffer.from(items.map(i => `${i.id}:${i.state}:${i.attempts}:${i.sha256 ?? ""}`).sort().join("|"))).slice(0, 16);
const safe = (s: string, fallback: string) => s.replace(/[^A-Za-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || fallback;
const disabled = () => new AppError("Bulk report card exports are not switched on for this environment", 503, true, "REPORT_EXPORT_DISABLED");
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

/** May this person export this class? ALL, or BRANCH for a class in one of their branches. Parents, students and platform sessions hold no such key. */
export function mayExportClass(access: Access, branchId: string | null): boolean {
	if (access.persona !== "STAFF" || access.realm !== "school") return false;
	const scope = access.scopeOf(EXPORT_PERMISSION);
	if (scope === "ALL") return true;
	return scope === "BRANCH" && !!branchId && access.canActInBranch(EXPORT_PERMISSION, branchId);
}

/*
| MULTI-CLASS / SCHOOL-WIDE EXPORT (W5). One request = one ZIP of separate per-class PDFs plus manifest.json. Never one giant PDF.
| Work is split per class and handed out by the fair dispatcher. A failed class is labelled in the manifest and can be retried alone; classes already rendered are never rendered again.
| Authorisation is re-checked on every call (create, poll, retry, download): the caller must still hold report_cards.export, be the requester, and still have scope over every class in the export.
| Rows and manifests carry ids, class names, counts and states only, never marks, names of students or remarks. Artifacts are deleted 24 hours after the terminal state.
*/
export class ReportExportService {
	private readonly controls: ReportPdfControls;
	constructor(private readonly d: Deps, private readonly now: () => Date = () => new Date()) { this.controls = d.controls ?? reportPdfControls(); }

	async create(input: { schoolId: string; tenantSchema: string; access: Access; termId?: string; classIds?: string[]; all?: boolean }): Promise<ExportView> {
		const c = this.controls, repo = this.d.reportCardsRepository, { access } = input;
		if (!c.dispatchEnabled) throw disabled();
		if (!access.can(EXPORT_PERMISSION) || access.persona !== "STAFF") throw new AppError("You do not have permission to export report cards", 403, true, "FORBIDDEN");
		const termId = input.termId ?? (await repo.currentTerm())?.id;
		if (!termId) throw new AppError("There is no current term. Pick a term", 409, true, "REPORT_CARDS_NO_TERM");
		let classes: Array<{ id: string; name: string }>;
		if (input.all) {
			if (access.scopeOf(EXPORT_PERMISSION) !== "ALL") throw new AppError("A school-wide export needs school-wide export access", 403, true, "FORBIDDEN");
			classes = (await repo.allClasses()).map(x => ({ id: x.id, name: x.name }));
		} else {
			const ids = [...new Set(input.classIds ?? [])];
			classes = [];
			for (const id of ids) {
				const cls = await repo.classOf(id);
				if (!cls || !mayExportClass(access, cls.branchId)) throw notFound(); // missing and out-of-scope look the same
				classes.push({ id: cls.id, name: cls.name });
			}
		}
		if (classes.length === 0) throw new AppError("Choose at least one class to export", 400, true, "REPORT_EXPORT_NO_CLASSES");
		if (c.exportMaxClasses !== null && classes.length > c.exportMaxClasses) { reportPdfMetrics.inc("report_pdf_requests", { kind: "export", outcome: "rejected", reason: "class_count" }); throw new AppError("This export has too many classes. Split it into smaller exports", 413, true, "REPORT_EXPORT_TOO_MANY_CLASSES"); }
		const { exportRow, items } = await this.d.reportExportsRepository.withAdmissionLock(async () => {
			await this.admitLive();
			return this.d.reportExportsRepository.create({ requestedById: access.userId, termId, scopeAll: !!input.all, classes });
		});
		for (const it of items) await this.d.exportDispatch.enqueue({ schoolId: input.schoolId, tenantSchema: input.tenantSchema, exportId: exportRow.id, itemId: it.id });
		reportPdfMetrics.inc("report_pdf_requests", { kind: "export", outcome: "accepted" });
		return this.view(exportRow, items);
	}

	/** The queued cap. Only meaningful under the admission lock, together with the write it admits. */
	private async admitLive(): Promise<void> {
		const max = this.controls.exportMaxQueuedPerSchool;
		if (max === null || (await this.d.reportExportsRepository.countLive()) < max) return;
		reportPdfMetrics.inc("report_pdf_requests", { kind: "export", outcome: "rejected", reason: "queued_cap" });
		throw new AppError("Exports are already being prepared for your school. Please try again when one has finished", 429, true, "REPORT_EXPORT_BUSY");
	}

	/** Loads the export only for someone who may still see it: requester, holding the key, with scope over every class. */
	private async authorised(id: string, access: Access): Promise<{ row: ReportExportRow; items: ReportExportItemRow[] }> {
		if (!access.can(EXPORT_PERMISSION) || access.persona !== "STAFF") throw notFound();
		const row = await this.d.reportExportsRepository.byId(id);
		if (!row || row.requestedById !== access.userId) throw notFound();
		const items = await this.d.reportExportsRepository.itemsOf(id);
		if (row.scopeAll) { if (access.scopeOf(EXPORT_PERMISSION) !== "ALL") throw notFound(); }
		else for (const it of items) { const cls = await this.d.reportCardsRepository.classOf(it.classId); if (!cls || !mayExportClass(access, cls.branchId)) throw notFound(); }
		return { row, items };
	}

	async status(id: string, access: Access): Promise<ExportView> { const { row, items } = await this.authorised(id, access); return this.view(row, items); }

	async download(id: string, access: Access): Promise<{ url: string; expiresInSeconds: number; filename: string; partial: boolean }> {
		const { row } = await this.authorised(id, access);
		if ((row.state !== "ready" && row.state !== "partial") || !row.objectKey || !row.sha256 || (row.expiresAt && row.expiresAt <= this.now())) throw new AppError("This export is not available to download", 409, true, "REPORT_EXPORT_NOT_READY");
		const bytes = await this.d.exportStore.get(row.objectKey);
		if (!bytes || sha(bytes) !== row.sha256) throw new AppError("This export is not available to download", 409, true, "REPORT_EXPORT_NOT_READY");
		const seconds = MAX_DOWNLOAD_URL_SECONDS;
		const url = await this.d.exportStore.signedUrl(row.objectKey, `report-cards-${row.state === "partial" ? "PARTIAL-" : ""}${safe(row.id.slice(0, 8), "export")}.zip`, seconds);
		return { url, expiresInSeconds: seconds, filename: "report-cards.zip", partial: row.state === "partial" };
	}

	/** Failed classes only. Needs the same authorisation; classes already rendered are left alone. */
	async retry(id: string, access: Access, tenantSchema: string, schoolId: string): Promise<ExportView> {
		if (!this.controls.dispatchEnabled) throw disabled();
		const { row } = await this.authorised(id, access);
		if (row.state !== "partial" && row.state !== "failed") throw new AppError("Only an export with failed classes can be retried", 409, true, "REPORT_EXPORT_NOT_RETRYABLE");
		// A retried export is live again, so it takes a queued slot like a new one.
		const moved = await this.d.reportExportsRepository.withAdmissionLock(async () => {
			await this.admitLive();
			return this.d.reportExportsRepository.requeueFailed(id, this.now(), this.controls.exportMaxItemAttempts);
		});
		if (moved.length === 0) throw new AppError("No failed class can be retried any more", 409, true, "REPORT_EXPORT_NOT_RETRYABLE");
		for (const it of moved) await this.d.exportDispatch.enqueue({ schoolId, tenantSchema, exportId: id, itemId: it.id });
		return this.status(id, access);
	}

	/** One class, from the dispatcher. Trusted system context (the job was authorised when it was created); it re-reads released revisions itself. */
	async runItem(job: ExportJob, leaseMs: number): Promise<"done" | "skipped" | "failed" | "lost"> {
		const repo = this.d.reportExportsRepository, now = this.now();
		const item = await repo.claimItem(job.itemId, now, leaseMs);
		if (!item || item.exportId !== job.exportId) return "lost";
		const exp = await repo.byId(item.exportId);
		if (!exp) return "lost";
		let outcome: "done" | "skipped" | "failed" = "done";
		// The claim's attempt number is its token: completion counts only while no later claim has replaced it.
		const finish = (o: Parameters<ReportExportsRepository["finishItem"]>[3]) => repo.finishItem(item.id, item.attempts, this.now(), o);
		let recorded = false, written: string | null = null;
		try {
			let loaded: Awaited<ReturnType<typeof loadClassPdfItems>> | null = null;
			try { loaded = await (this.d.classItems ?? loadClassPdfItems)(this.d.reportCardsRepository, exp.termId, item.classId, "published", { revisions: this.d.reportCardRevisionsRepository, snapshots: this.d.reportSnapshotsRepository }); }
			catch (e) { if (!(e instanceof AppError && e.code === "REPORT_CARDS_NOTHING_PUBLISHED")) throw e; }
			const maxCards = this.controls.classMaxCards;
			if (!loaded || loaded.items.length === 0) { recorded = await finish({ state: "skipped" }); outcome = "skipped"; }
			else if (maxCards !== null && loaded.items.length > maxCards) {
				// The same bound as the class-PDF route (S3-B), applied before anything is rendered or stored.
				reportPdfMetrics.inc("report_pdf_requests", { kind: "export", outcome: "rejected", reason: "class_size" });
				recorded = await finish({ state: "failed", lastError: "class_too_large" });
				outcome = "failed";
			} else {
				const { buffer } = await this.d.reportCardRenderer.classPdf(job.schoolId, exp.termId, item.classId, loaded.items);
				const key = itemObjectKey(job.schoolId, exp.id, item.id, item.attempts);
				written = key;
				await this.d.exportStore.put(key, buffer, "application/pdf");
				const back = await this.d.exportStore.get(key);
				if (!back || sha(back) !== sha(buffer)) throw new Error("stored object could not be verified");
				recorded = await finish({ state: "ready", cardCount: loaded.items.length, objectKey: key, sha256: sha(buffer), byteSize: buffer.length });
			}
		} catch {
			recorded = await finish({ state: "failed", lastError: "render_failed" }); // a fixed code: never the error text, which could carry content
			outcome = "failed";
		}
		if (!recorded) {
			// Replaced by a later claim (or already recorded): this work is stale, so it counts for nothing and triggers nothing.
			if (written && (await repo.itemById(item.id))?.objectKey !== written) await this.d.exportStore.remove([written]).catch(() => undefined);
			return "lost";
		}
		reportPdfMetrics.inc("report_pdf_jobs", { kind: "export_item", outcome: outcome === "done" ? "completed" : outcome });
		await this.finalise(exp.id, job.schoolId);
		return outcome;
	}

	/*
	| FINALISATION. When no class is waiting or running: build the ZIP from the stored class PDFs and settle the export once. Safe to call again at any time:
	| a failure before settlement throws and leaves the export live, and the sweep calls this again (also after a restart). The ZIP is deterministic and named after
	| the class results it was built from; settlement happens under the export lock and only if those results still stand.
	*/
	async finalise(exportId: string, schoolId: string): Promise<boolean> {
		const repo = this.d.reportExportsRepository;
		if ((await repo.unfinished(exportId)) > 0) return false;
		const exp = await repo.byId(exportId);
		if (!exp || (exp.state !== "queued" && exp.state !== "running")) return false;
		const items = await repo.itemsOf(exportId);
		const generation = generationOf(items);
		const ready = items.filter(i => i.state === "ready" && i.objectKey), failed = items.filter(i => i.state === "failed");
		const nothing = { state: "failed" as const, objectKey: null, sha256: null, byteSize: null };
		// Nothing rendered because something failed: 'failed', no artifact. Nothing rendered because every class was skipped (nothing published) is a real result:
		// a ZIP holding only the manifest, so 'ready' always means there is something to download.
		if (ready.length === 0 && failed.length > 0) return this.settleGeneration(exp, generation, nothing);
		const files: Array<{ it: ReportExportItemRow; bytes: Buffer; name: string }> = [];
		for (const it of ready) {
			const bytes = await this.d.exportStore.get(it.objectKey!);
			if (!bytes) { await this.recoverMissing(schoolId, exportId, it); return false; }
			if (it.sha256 !== sha(bytes)) return this.settleGeneration(exp, generation, nothing);
			files.push({ it, bytes, name: `${safe(it.className, "class")}-${it.classId.slice(0, 8)}.pdf` });
		}
		const manifest = {
			exportId, termId: exp.termId, requestedAt: exp.requestedAt.toISOString(), complete: failed.length === 0,
			classes: items.map(i => ({ classId: i.classId, className: i.className, state: i.state, cardCount: i.cardCount, reason: reasonOf(i), file: files.find(f => f.it.id === i.id)?.name ?? null, sha256: i.sha256 })),
		};
		const zip = buildZip([{ name: "manifest.json", data: Buffer.from(JSON.stringify(manifest, null, 2)) }, ...files.map(f => ({ name: f.name, data: f.bytes }))]);
		const key = zipObjectKey(schoolId, exportId, generation);
		await this.d.exportStore.put(key, zip, "application/zip");
		return this.settleGeneration(exp, generation, { state: failed.length ? "partial" : "ready", objectKey: key, sha256: sha(zip), byteSize: zip.length });
	}

	/** Settles only if the export is still live with the same class results. A ZIP that lost, or was replaced, is removed. */
	private async settleGeneration(exp: ReportExportRow, generation: string, o: { state: "ready" | "partial" | "failed"; objectKey: string | null; sha256: string | null; byteSize: number | null }): Promise<boolean> {
		const repo = this.d.reportExportsRepository;
		const { settled, keep } = await repo.withAdmissionLock(async () => {
			const current = await repo.byId(exp.id);
			const now = this.now();
			const stands = (await repo.unfinished(exp.id)) === 0 && generationOf(await repo.itemsOf(exp.id)) === generation;
			const ok = stands && await repo.settle(exp.id, now, { ...o, expiresAt: new Date(now.getTime() + ARTIFACT_RETENTION_MS) });
			return { settled: ok, keep: ok ? o.objectKey : current?.objectKey ?? null };
		});
		// Best effort: anything left behind is in the export's folder and goes when the export expires.
		const unwanted = [settled ? exp.objectKey : o.objectKey].filter((k): k is string => !!k && k !== keep);
		if (unwanted.length) await this.d.exportStore.remove(unwanted).catch(() => undefined);
		if (settled && o.objectKey) reportPdfMetrics.inc("report_pdf_jobs", { kind: "export", outcome: o.state === "partial" ? "partial" : "completed" });
		return settled;
	}

	/**
	 * A class PDF could not be read. The store answers null for an outage as well as for a missing file, so ask it what exists: if the file is there (or the store cannot
	 * say) this throws and the export is tried again later; if it is really gone the class is rendered again (or fails, once its attempts are used up).
	 */
	private async recoverMissing(schoolId: string, exportId: string, item: ReportExportItemRow): Promise<void> {
		const folder = exportFolder(schoolId, exportId);
		if ((await this.d.exportStore.list(folder)).includes(item.objectKey!.slice(folder.length + 1))) throw new Error("class PDF could not be read");
		const repo = this.d.reportExportsRepository;
		await repo.withAdmissionLock(() => repo.requeueLost(item, this.now(), this.controls.exportMaxItemAttempts));
	}

	/**
	 * Maintenance: live exports with every class done but no result are finalised; artifacts of exports 24 h past their terminal state are deleted (rows stay as audit
	 * metadata); items nobody is working on go back to the dispatcher.
	 */
	async sweep(schoolId: string, tenantSchema: string, staleAfterMs: number, limit: number): Promise<{ finalised: number; expired: number; requeued: number }> {
		const repo = this.d.reportExportsRepository, now = this.now();
		let finalised = 0, expired = 0;
		for (const e of await repo.finalisable(limit)) {
			try { if (await this.finalise(e.id, schoolId)) finalised++; }
			catch (error) {
				// One export that cannot be finalised must not hold back the others: it goes to the back of the line.
				reportPdfMetrics.inc("report_pdf_jobs", { kind: "export", outcome: "deferred", reason: "storage_error" });
				Sentry.captureException(error, { extra: { exportId: e.id } });
				await repo.touch(e.id, this.now());
			}
		}
		for (const e of await repo.expirable(now, limit)) {
			const items = await repo.itemsOf(e.id);
			const folder = exportFolder(schoolId, e.id);
			const stored = (await this.d.exportStore.list(folder)).map(n => `${folder}/${n}`);
			await this.d.exportStore.remove([...new Set([...stored, ...(e.objectKey ? [e.objectKey] : []), ...items.flatMap(i => i.objectKey ? [i.objectKey] : [])])]);
			await repo.markExpired(e.id, now); expired++;
		}
		const stale = await repo.staleItems(now, new Date(now.getTime() - staleAfterMs), limit);
		for (const it of stale) await this.d.exportDispatch.enqueue({ schoolId, tenantSchema, exportId: it.exportId, itemId: it.id });
		return { finalised, expired, requeued: stale.length };
	}

	private view(row: ReportExportRow, items: ReportExportItemRow[]): ExportView {
		return {
			id: row.id, state: row.state, termId: row.termId, scopeAll: row.scopeAll, requestedAt: row.requestedAt, expiresAt: row.expiresAt,
			complete: row.state === "ready" && items.every(i => i.state === "ready" || i.state === "skipped"),
			classes: items.map(i => ({ classId: i.classId, className: i.className, state: i.state, cardCount: i.cardCount, reason: reasonOf(i) })),
		};
	}
}
