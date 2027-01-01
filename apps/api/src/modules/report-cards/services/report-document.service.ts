import { createHash } from "node:crypto";
import { AppError } from "../../../shared/errors/domain.errors";
import type { ReportDocumentRow, ReportDocumentsRepository } from "../repositories/report-documents.repository";
import type { ReportCardRevisionsRepository, RevisionRow } from "../repositories/report-card-revisions.repository";
import type { ReportSnapshotsRepository } from "../repositories/report-snapshots.repository";
import { snapshotOf } from "../repositories/card-table";
import { frozenPresentation, templateDataFor } from "./report-card-renderer.service";
import { currentRenderVersion, rendererFor } from "../../../infrastructure/pdf/render-versions";
import { ReportPdfControls, reportPdfControls } from "./report-pdf-controls";
import { reportPdfMetrics } from "./report-pdf-metrics";
import type { ReportCardTemplateData, ReportCardTemplateName } from "../../../infrastructure/pdf/report-card.html";

export interface DocumentJob { schoolId: string; tenantSchema: string; documentId: string }
export interface DocumentQueuePort { enqueue(jobId: string, job: DocumentJob): Promise<unknown> }
export interface DocumentStorePort { put(path: string, bytes: Buffer): Promise<void>; get(path: string): Promise<Buffer | null>; remove(path: string): Promise<void> }
export interface DocumentRenderPort { render(templateKey: ReportCardTemplateName, data: ReportCardTemplateData, renderVersion: string): Promise<Buffer> }
/** The live look, used only for a revision released before W2 (no frozen snapshots exist for it). */
export interface LiveContextPort { context(schoolId: string): Promise<{ templateKey: ReportCardTemplateName; ctx: Pick<ReportCardTemplateData, "school" | "branding" | "letterhead"> }> }

interface Deps {
	reportDocumentsRepository: ReportDocumentsRepository; reportCardRevisionsRepository: ReportCardRevisionsRepository; reportSnapshotsRepository: ReportSnapshotsRepository;
	documentQueue: DocumentQueuePort; documentStore: DocumentStorePort; documentRender: DocumentRenderPort; liveContext: LiveContextPort;
	controls?: ReportPdfControls;
}

export type DocumentState = "not_requested" | "pending" | "ready" | "failed";

/** Colon-free, non-numeric, derived on the server from the school and the document: the same document always has the same job. */
export const documentJobId = (schoolId: string, documentId: string): string => `rcdoc-${createHash("sha256").update(`${schoolId}\n${documentId}`).digest("hex")}`;
/** One object per claim, so a worker that lost its lease can never overwrite the bytes of the attempt that replaced it. */
export const documentObjectKey = (schoolId: string, revisionId: string, documentId: string, attempt: number): string => `schools/${schoolId}/report-cards/documents/${revisionId}/${documentId}-a${attempt}.pdf`;
const LEASE_MS = 5 * 60 * 1000;
/** A live render renews its lease; one that is still not done after this many renewals is treated as hung and may be replaced. */
const MAX_LEASE_RENEWALS = 6;
const sha256Of = (b: Buffer): string => createHash("sha256").update(b).digest("hex");
const busy = (reason: "queued_cap" | "rate") => new AppError("Report card PDFs are being prepared for your school at the moment. Please try again in a few minutes", 429, true, "REPORT_PDF_BUSY", { reason } as never);

/*
| THE ISSUED INDIVIDUAL PDF (W3). Nothing is generated at release. The FIRST permitted request creates the document row (one per revision, unique in the database),
| and queues one idempotent job; later requests only read its state. A ready document is write-once (database trigger) and kept for the life of the revision.
| Order of a render: claim (compare-and-set lease) -> render from the revision's frozen content and look -> write the attempt's own object -> read it back and compare hashes -> mark ready.
| Every later write is fenced by the claim's attempt number and a still-valid lease; an attempt that loses removes its own object and changes nothing else. Viewing a report never reads or waits for any of this.
*/
export class ReportDocumentService {
	private readonly controls: ReportPdfControls;
	constructor(private readonly d: Deps, private readonly now: () => Date = () => new Date(), private readonly leaseMs: number = LEASE_MS) { this.controls = d.controls ?? reportPdfControls(); }

	async stateOf(revisionId: string): Promise<{ state: DocumentState; attempts?: number }> {
		const row = await this.d.reportDocumentsRepository.byRevision(revisionId);
		return row ? { state: row.state, attempts: row.attempts } : { state: "not_requested" };
	}

	/** Called for a permitted caller after the card/scope checks. Creates, re-queues or just reports. Never renders inline. */
	async request(input: { revision: RevisionRow; schoolId: string; tenantSchema: string; userId: string | null }): Promise<{ state: DocumentState; created: boolean }> {
		const repo = this.d.reportDocumentsRepository, c = this.controls;
		reportPdfMetrics.inc("report_pdf_requests", { kind: "document", outcome: "requested" });
		let row = await repo.byRevision(input.revision.id);
		if (row?.state === "ready") { reportPdfMetrics.inc("report_pdf_requests", { kind: "document", outcome: "existing" }); return { state: "ready", created: false }; }
		const exhausted = (r: ReportDocumentRow) => r.state === "failed" && c.documentMaxAttempts !== null && r.attempts >= c.documentMaxAttempts;
		if (row && exhausted(row)) return { state: "failed", created: false };
		let created = false;
		if (!row || row.state === "failed") {
			// The count and the write happen under one per-school lock, and the row is read again inside it: a concurrent request may have got there first.
			({ row, created } = await repo.withAdmissionLock(async () => {
				const current = await repo.byRevision(input.revision.id);
				if (current && (current.state !== "failed" || exhausted(current))) return { row: current, created: false };
				await this.admit();
				if (!current) {
					const r = await repo.createPending({ revisionId: input.revision.id, templateVersionId: input.revision.templateVersionId ?? null, brandingSnapshotId: input.revision.brandingSnapshotId ?? null, renderVersion: await this.versionOf(input.revision), requestedById: input.userId });
					if (r.created) await repo.recordAdmission(r.row.id, this.now());
					return r;
				}
				if (await repo.requeueFailed(current.id)) await repo.recordAdmission(current.id, this.now());
				return { row: (await repo.byId(current.id))!, created: false };
			}));
		}
		if (row.state === "failed") return { state: "failed", created: false };
		if (row.state === "ready") return { state: "ready", created: false };
		await this.d.documentQueue.enqueue(documentJobId(input.schoolId, row.id), { schoolId: input.schoolId, tenantSchema: input.tenantSchema, documentId: row.id });
		reportPdfMetrics.inc("report_pdf_requests", { kind: "document", outcome: created ? "created" : "existing" });
		return { state: "pending", created };
	}

	/** The renderer version this revision was released with (the current one for a pre-W2 release). Refuses a version that can no longer be printed, before anything is created. */
	private async versionOf(revision: RevisionRow): Promise<string> {
		const frozen = revision.templateVersionId && revision.brandingSnapshotId ? await this.d.reportSnapshotsRepository.loadFrozen(revision.templateVersionId, revision.brandingSnapshotId) : null;
		const version = frozen?.template.renderVersion ?? currentRenderVersion();
		rendererFor(version);
		return version;
	}

	private async admit(): Promise<void> {
		const repo = this.d.reportDocumentsRepository, c = this.controls;
		if (c.documentMaxQueuedPerSchool !== null && (await repo.countPending()) >= c.documentMaxQueuedPerSchool) { reportPdfMetrics.inc("report_pdf_requests", { kind: "document", outcome: "rejected", reason: "queued_cap" }); throw busy("queued_cap"); }
		if (c.documentRequestsPerWindow !== null && c.documentWindowSeconds !== null) {
			const since = new Date(this.now().getTime() - c.documentWindowSeconds * 1000);
			if ((await repo.countAdmittedSince(since)) >= c.documentRequestsPerWindow) { reportPdfMetrics.inc("report_pdf_requests", { kind: "document", outcome: "rejected", reason: "rate" }); throw busy("rate"); }
		}
	}

	/** The bytes of a ready document, checked against the recorded hash. Null when there is nothing trustworthy to serve. */
	async bytes(revisionId: string): Promise<{ bytes: Buffer; row: ReportDocumentRow } | null> {
		const row = await this.d.reportDocumentsRepository.byRevision(revisionId);
		if (!row || row.state !== "ready" || !row.objectKey) return null;
		const bytes = await this.d.documentStore.get(row.objectKey);
		if (!bytes || bytes.length !== row.byteSize || sha256Of(bytes) !== row.sha256) return null;
		reportPdfMetrics.inc("report_pdf_requests", { kind: "document", outcome: "served" });
		return { bytes, row };
	}

	/**
	 * The worker. Returns "ready" (done or already done), "skipped" (someone else holds it), "deferred" (the per-school active cap is full: put it back) or throws on a failed render.
	 * Reaching the attempt bound marks the document failed instead of throwing again.
	 */
	async run(schoolId: string, documentId: string): Promise<"ready" | "skipped" | "deferred"> {
		const repo = this.d.reportDocumentsRepository, c = this.controls;
		const existing = await repo.byId(documentId);
		if (!existing) return "skipped";
		if (existing.state === "ready") return "ready";
		if (existing.state !== "pending") return "skipped";
		// Counting the active renders and taking the lease is one step, so two workers cannot both take the last slot.
		const claimed = await repo.withAdmissionLock(async () => {
			const now = this.now();
			if (c.documentMaxActivePerSchool !== null && (await repo.countActive(now)) >= c.documentMaxActivePerSchool) return "deferred" as const;
			return repo.claim(documentId, this.leaseMs, now);
		});
		if (claimed === "deferred") { reportPdfMetrics.inc("report_pdf_jobs", { kind: "document", outcome: "deferred", reason: "active_cap" }); return "deferred"; }
		if (!claimed) return "skipped";
		const attempt = claimed.attempts;
		let renewals = 0, written: string | null = null;
		const heartbeat = setInterval(() => { if (++renewals <= MAX_LEASE_RENEWALS) void repo.renewLease(claimed.id, attempt, this.leaseMs, this.now()).catch(() => undefined); }, Math.max(1, Math.floor(this.leaseMs / 3)));
		/** Removes this attempt's object unless the row points at it. Best effort: a leftover is never served. */
		const discard = async () => { if (written && (await repo.byId(claimed.id))?.objectKey !== written) await this.d.documentStore.remove(written).catch(() => undefined); };
		try {
			const revision = (await this.d.reportCardRevisionsRepository.byId(claimed.revisionId))!;
			const snap = snapshotOf(revision);
			if (!snap || revision.status !== "released" && revision.status !== "superseded") throw new Error("revision has no printable content");
			let look: { templateKey: ReportCardTemplateName; renderVersion?: string; ctx: Pick<ReportCardTemplateData, "school" | "branding" | "letterhead"> };
			if (claimed.templateVersionId && claimed.brandingSnapshotId) {
				const f = await this.d.reportSnapshotsRepository.loadFrozen(claimed.templateVersionId, claimed.brandingSnapshotId);
				if (!f) throw new Error("frozen look is missing");
				const p = frozenPresentation(f.template, f.branding);
				look = { templateKey: p.templateKey, renderVersion: p.renderVersion, ctx: p.ctx };
			} else look = await this.d.liveContext.context(schoolId);
			const data = templateDataFor(snap, { teacherRemark: revision.teacherRemark, principalRemark: revision.principalRemark }, look.ctx, false);
			const bytes = await this.d.documentRender.render(look.templateKey, data, look.renderVersion ?? currentRenderVersion());
			const key = documentObjectKey(schoolId, claimed.revisionId, claimed.id, attempt);
			written = key;
			await this.d.documentStore.put(key, bytes);
			const back = await this.d.documentStore.get(key);
			const sha256 = sha256Of(bytes);
			if (!back || sha256Of(back) !== sha256) throw new Error("stored object could not be verified");
			if (!(await repo.markReady(claimed.id, attempt, { objectKey: key, sha256, byteSize: bytes.length }, this.now()))) { await discard(); return "skipped"; }
			reportPdfMetrics.inc("report_pdf_jobs", { kind: "document", outcome: "ready" });
			return "ready";
		} catch (err) {
			const message = err instanceof Error ? err.message : "render failed";
			const last = c.documentMaxAttempts !== null && attempt >= c.documentMaxAttempts;
			const held = last ? await repo.markFailed(claimed.id, attempt, message, this.now()) : await repo.releaseLease(claimed.id, attempt, message, this.now());
			await discard();
			if (!held) return "skipped"; // replaced or lapsed: no outcome, no retry
			if (last) {
				reportPdfMetrics.inc("report_pdf_jobs", { kind: "document", outcome: "failed", reason: "render_error" });
				return "skipped";
			}
			reportPdfMetrics.inc("report_pdf_jobs", { kind: "document", outcome: "retried", reason: "render_error" });
			throw err;
		} finally { clearInterval(heartbeat); }
	}

	/** Bounded sweep: pending documents nobody is working on are queued again (documents somebody asked for only; nothing is owed for unrequested reports). */
	async sweep(schoolId: string, tenantSchema: string, olderThanMs: number, limit: number): Promise<number> {
		const now = this.now();
		const rows = await this.d.reportDocumentsRepository.orphans(now, new Date(now.getTime() - olderThanMs), limit);
		for (const r of rows) await this.d.documentQueue.enqueue(documentJobId(schoolId, r.id), { schoolId, tenantSchema, documentId: r.id });
		return rows.length;
	}
}
