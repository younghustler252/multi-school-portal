import type { Access } from "../../../foundation/access.service";
import type { ReportCardsRepository } from "../repositories/report-cards.repository";
import { CARD_INCLUDE, snapshotOf } from "../repositories/card-table";
import type { ReportCardRevisionsRepository } from "../repositories/report-card-revisions.repository";
import type { ReportCardRenderer } from "../services/report-card-renderer.service";
import type { PdfCacheService } from "../services/pdf-cache.service";
import { isUsablePdf } from "../services/pdf-cache.service";
import type { ReportSnapshotsRepository } from "../repositories/report-snapshots.repository";
import { frozenPresentation, type FrozenPresentation } from "../services/report-card-renderer.service";
import { AppError } from "../../../shared/errors/domain.errors";
import { reportPdfControls, type ReportPdfControls } from "../services/report-pdf-controls";
import { reportPdfMetrics } from "../services/report-pdf-metrics";
import { TenantContext } from "../../../infrastructure/database/prisma/tenant.context";
import type { ReportDocumentService } from "../services/report-document.service";
import { documentFilename } from "./report-document.usecases";
import { releasedContent } from "../services/released-report.view";
import { loadClassPdfItems } from "../services/class-pdf-items";
import { cardsViewWhere, isFamily, mayViewClass } from "../services/report-card-scope";
import { reportCardErrors } from "../domain/report-cards.errors";
import { isVisibleCard } from "../domain/report-card.policy";
import { CLASS_PDF_JOB_ID_PATTERN, classPdfJobId } from "../services/class-pdf-job-id";
import type { ClassPdfQueryType } from "../dtos/report-card.dto";

interface Dependencies { reportCardsRepository: ReportCardsRepository; reportCardRenderer: ReportCardRenderer; reportCardRevisionsRepository: ReportCardRevisionsRepository; reportSnapshotsRepository?: ReportSnapshotsRepository }

/*
| A class PDF can take long enough to render (a big class, a cold cache) that an HTTP/gateway timeout would cut the
| request off before it finishes — the cache write would still happen, but the caller gets a failure for a PDF that
| actually succeeded a moment later. So rendering a class PDF goes through a queue (`ClassPdfQueuePort`); the route
| only ever blocks for the cheap "is it already cached?" check. Lazily loaded, like `TicketStore`/`redisTicketStore`,
| so importing this file never opens a queue connection (tests inject a fake).
*/
export interface ClassPdfQueuePort {
    enqueue(jobId: string, job: { schoolId: string; tenantSchema: string; termId: string; classId: string; template?: string; include: "published" | "all" }): Promise<unknown>;
    /**
     * The job's own data and a way to read its state, or null when there is no such job (expired from the queue, or never existed).
     * `state` is a separate call so a caller can refuse before any state is read. "queued" covers both waiting and active; "done" / "failed" are terminal.
     */
    find(jobId: string): Promise<ClassPdfJobHandle | null>;
}
export interface ClassPdfJobHandle {
    data: { schoolId: string; tenantSchema: string; termId: string; classId: string; template?: string; include: "published" | "all" };
    state(): Promise<"queued" | "done" | "failed" | "unknown">;
}

/** The real queue (BullMQ/Redis), loaded on first use. */
export function bullClassPdfQueue(): ClassPdfQueuePort {
    return {
        async enqueue(jobId, job) {
            const { enqueueClassPdf } = await import("../../../infrastructure/jobs/queues/class-pdf.queue");
            await enqueueClassPdf(jobId, job);
        },
        async find(jobId) {
            const { classPdfQueue } = await import("../../../infrastructure/jobs/queues/class-pdf.queue");
            const job = await classPdfQueue.getJob(jobId);
            if (!job) return null;
            return {
                data: { schoolId: job.data.schoolId, tenantSchema: job.data.tenantSchema, termId: job.data.termId, classId: job.data.classId, template: job.data.template, include: job.data.include },
                async state() {
                    const state = await job.getState();
                    if (state === "completed") return "done";
                    if (state === "failed") return "failed";
                    return state === "unknown" ? "unknown" : "queued";
                },
            };
        },
    };
}

/** Families always get the school's own template; only staff may try another one. */
const requestedFor = (access: Access, template?: string): string | undefined => (isFamily(access) ? undefined : template);

async function loadCard(d: Dependencies, id: string, access: Access) {
	const row = await d.reportCardsRepository.cards.findFirst({ where: { AND: [{ id }, cardsViewWhere(access)] }, include: CARD_INCLUDE });
	if (!row) throw reportCardErrors.notFound();
	const rev = (await d.reportCardRevisionsRepository.currentReleased([row.id])).get(row.id);
	if (isFamily(access) && !rev) throw reportCardErrors.notFound();
	if (rev) {
		const c = releasedContent(rev);
		if (!c.snapshot) throw reportCardErrors.noPdf();
		return { row, snap: c.snapshot, content: { teacherRemark: c.teacherRemark, principalRemark: c.principalRemark }, draft: false, frozen: await frozenOf(d, rev), revision: rev };
	}
	const snap = snapshotOf(row);
	if (!snap) throw reportCardErrors.noPdf();
	return { row, snap, content: { teacherRemark: row.teacherRemark, principalRemark: row.principalRemark }, draft: !isVisibleCard(row.status), frozen: null as FrozenPresentation | null, revision: null };
}

/** The look frozen at release (W2), or null for a revision released before snapshots existed (rendered with live branding, as before). */
export async function frozenOf(d: { reportSnapshotsRepository?: ReportSnapshotsRepository }, rev: { templateVersionId?: string | null; brandingSnapshotId?: string | null }): Promise<FrozenPresentation | null> {
	if (!rev.templateVersionId || !rev.brandingSnapshotId || !d.reportSnapshotsRepository) return null;
	const f = await d.reportSnapshotsRepository.loadFrozen(rev.templateVersionId, rev.brandingSnapshotId);
	return f ? frozenPresentation(f.template, f.branding) : null;
}

/*
| PREVIEW of one card as HTML (JSON { html, template }): the SAME markup the PDF is printed from, so the screen shows what will print.
| Show it in an <iframe srcdoc sandbox>. (An iframe cannot send the login header, so the page is returned as data, not as a URL.)
| Staff can add ?template= to try another template without saving anything. A card that is not published is marked DRAFT.
*/
export class ReportCardPreviewUseCase {
    constructor(private readonly d: Dependencies) {}
    async execute(id: string, schoolId: string, access: Access, template?: string) {
        const { snap, content, draft } = await loadCard(this.d, id, access);
        const r = await this.d.reportCardRenderer.cardHtml(schoolId, snap, content, draft, requestedFor(access, template));
        return { template: r.template, fellBack: r.fellBack, html: this.d.reportCardRenderer.html(r.template, r.data, r.renderVersion) };
    }
}

/* THE PDF of one card (report_cards.view for that card, plus the plan feature report_cards.pdf, checked on the route). Cached by content hash. */
export class ReportCardPdfUseCase {
	constructor(private readonly d: Dependencies & { reportDocumentService?: ReportDocumentService }) {}
	async execute(id: string, schoolId: string, access: Access, template?: string, actor: { userId: string | null } = { userId: null }): Promise<{ buffer: Buffer; filename: string; cached: boolean } | { pending: true; state: string }> {
		const { row, snap, content, draft, frozen, revision } = await loadCard(this.d, id, access);
		const requested = requestedFor(access, template);
		if (revision && !requested && this.d.reportDocumentService) {
			const ready = await this.d.reportDocumentService.bytes(revision.id);
			if (ready) return { buffer: ready.bytes, filename: documentFilename(row, revision), cached: true };
			const r = await this.d.reportDocumentService.request({ revision, schoolId, tenantSchema: TenantContext.getSchema(), userId: actor.userId });
			if (r.state !== "ready") return { pending: true, state: r.state };
			const again = await this.d.reportDocumentService.bytes(revision.id);
			if (again) return { buffer: again.bytes, filename: documentFilename(row, revision), cached: true };
			return { pending: true, state: "pending" };
		}
		const { buffer, cached } = await this.d.reportCardRenderer.cardPdf(schoolId, row.termId, row.id, snap, content, draft, requested, frozen);
		const safe = `${snap.student.firstName}-${snap.student.lastName}-${snap.term}`.replace(/[^A-Za-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
		return { buffer, filename: `${safe || "report-card"}.pdf`, cached };
	}
}

const safeFilename = (name: string): string => `${name.replace(/[^A-Za-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "class"}-report-cards.pdf`;

type ClassPdfResult =
    | { status: "ready"; buffer: Buffer; filename: string; cardCount: number; cached: boolean }
    | { status: "queued"; jobId: string; filename: string; cardCount: number };

/*
| GET /report-cards/class-pdf: every card of a class, in one PDF, one page break after each.
| Staff only (mayViewClass: ALL, or the class teacher). `include=published` (default) only cards that are published/sent;
| `include=all` any card that has content yet, drafts included (each one watermarked DRAFT by the renderer).
| Cached by content hash: the whole document is rebuilt only when a card in it, or the branding, actually changed.
| A CACHE HIT answers with the PDF straight away. A MISS never renders inline (a big class could outrun an HTTP
| timeout): it enqueues a background job and answers 202 with a job id; GET .../class-pdf/status/:jobId polls it,
| and once "done" the SAME class-pdf request (now a cache hit) returns the PDF.
*/
export class ClassPdfUseCase {
    constructor(private readonly d: Dependencies & { classPdfQueue: ClassPdfQueuePort; pdfCacheService: PdfCacheService; controls?: ReportPdfControls }) {}
    async execute(query: ClassPdfQueryType, schoolId: string, tenantSchema: string, access: Access): Promise<ClassPdfResult> {
        if (isFamily(access)) throw reportCardErrors.notAllowed("download a whole class's report cards");
        const repo = this.d.reportCardsRepository;
        const termId = query.termId ?? (await repo.currentTerm())?.id;
        if (!termId) throw reportCardErrors.termNotFound();
        const cls = await repo.classOf(query.classId);
        if (!cls) throw reportCardErrors.classNotFound();
        if (!mayViewClass(access, cls.classTeacherId, cls.branchId)) throw reportCardErrors.cannotSee();

        const { items } = await loadClassPdfItems(repo, termId, query.classId, query.include, { revisions: this.d.reportCardRevisionsRepository, snapshots: this.d.reportSnapshotsRepository });
        const limit = (this.d.controls ?? reportPdfControls()).classMaxCards;
        if (limit !== null && items.length > limit) { reportPdfMetrics.inc("report_pdf_requests", { kind: "class", outcome: "rejected", reason: "class_size" }); throw new AppError("This class has too many report cards for one PDF. Ask your administrator to raise the limit", 413, true, "REPORT_PDF_CLASS_TOO_LARGE"); }
        const filename = safeFilename(cls.name);

        const { hash, folder, templateName } = await this.d.reportCardRenderer.classPdfKey(schoolId, termId, query.classId, items, query.template);
        const cached = await this.d.pdfCacheService.peek(folder, hash);
        if (cached && isUsablePdf(cached)) return { status: "ready", buffer: cached, filename, cardCount: items.length, cached: true };

        const jobId = classPdfJobId({ schoolId, tenantSchema, termId, classId: query.classId, template: templateName, include: query.include, contentHash: hash });
        // The job's `template` is an OVERRIDE for the worker. With frozen looks only an explicit request may override: passing the resolved name would make the worker
        // print released cards with today's branding, under a hash this route never looks for. With live looks only, the resolved name pins what this request saw.
        const template = query.template ?? (items.some(i => i.frozen) ? undefined : templateName);
        await this.d.classPdfQueue.enqueue(jobId, { schoolId, tenantSchema, termId, classId: query.classId, template, include: query.include });
        return { status: "queued", jobId, filename, cardCount: items.length };
    }
}

/*
| GET /report-cards/class-pdf/status/:jobId. Once "done", repeat the original GET /report-cards/class-pdf request: it will now be a cache hit.
| The route gates (sign-in, tenant, report_cards.view, the report_cards.pdf plan feature) run first. After them, every way the job can be unavailable to this
| caller gives the SAME answer, the same 404 body, and the job state is never read until the checks pass:
|   - an id that does not exist, expired, or is in the old 16-hex format (never looked up);
|   - a job of another school or tenant schema (compared with the verified request, never a client value);
|   - a job whose class is missing in this tenant, or outside the caller's CURRENT scope (ALL, the branch of the class, or the class teacher). The class and
|     term come from the job's own data; scope is checked now, not as it was when the job was queued.
*/
export class ClassPdfStatusUseCase {
    constructor(private readonly d: { classPdfQueue: ClassPdfQueuePort; reportCardsRepository: ReportCardsRepository; reportCardRenderer: ReportCardRenderer; pdfCacheService: PdfCacheService; reportCardRevisionsRepository?: ReportCardRevisionsRepository; reportSnapshotsRepository?: ReportSnapshotsRepository }) {}
    async execute(jobId: string, schoolId: string, tenantSchema: string, access: Access): Promise<{ status: "queued" | "done" | "failed" | "unknown" }> {
        if (isFamily(access)) throw reportCardErrors.notAllowed("see class report card jobs");
        if (!CLASS_PDF_JOB_ID_PATTERN.test(jobId)) throw reportCardErrors.classPdfJobNotFound();
        const job = await this.d.classPdfQueue.find(jobId);
        if (!job || job.data.schoolId !== schoolId || job.data.tenantSchema !== tenantSchema) throw reportCardErrors.classPdfJobNotFound();
        const cls = await this.d.reportCardsRepository.classOf(job.data.classId);
        if (!cls || !mayViewClass(access, cls.classTeacherId, cls.branchId)) throw reportCardErrors.classPdfJobNotFound();
        const state = await job.state();
        if (state !== "done") return { status: state };
        const usable = await this.cacheIsUsable(job.data, schoolId).catch(() => false);
        return { status: usable ? "done" : "unknown" };
    }

    /** A completed job record is not proof of a PDF: "done" is reported only when the PDF for the class's CURRENT content is in the cache and is a real PDF. Fails closed: any error while validating means "unknown", never "done". */
    private async cacheIsUsable(data: ClassPdfJobHandle["data"], schoolId: string): Promise<boolean> {
        const { reportCardRenderer, pdfCacheService } = this.d;
        const { items } = await loadClassPdfItems(this.d.reportCardsRepository, data.termId, data.classId, data.include, { revisions: this.d.reportCardRevisionsRepository, snapshots: this.d.reportSnapshotsRepository });
        if (!items.length) return false;
        const { hash, folder } = await reportCardRenderer.classPdfKey(schoolId, data.termId, data.classId, items, data.template);
        const hit = await pdfCacheService.peek(folder, hash);
        return !!hit && isUsablePdf(hit);
    }
}

/**
 * The background job itself (run by the worker, inside the school's tenant context — never called from a route).
 * No access check: the route already checked access before enqueueing; the worker is trusted system code re-doing
 * the (cheap) gather and the (expensive) render + cache write.
 */
export class ClassPdfJobRunner {
    constructor(private readonly d: { reportCardsRepository: ReportCardsRepository; reportCardRenderer: ReportCardRenderer; reportCardRevisionsRepository?: ReportCardRevisionsRepository; reportSnapshotsRepository?: ReportSnapshotsRepository }) {}
    async run(schoolId: string, termId: string, classId: string, include: "published" | "all", template?: string): Promise<void> {
        const { items } = await loadClassPdfItems(this.d.reportCardsRepository, termId, classId, include, { revisions: this.d.reportCardRevisionsRepository, snapshots: this.d.reportSnapshotsRepository });
        await this.d.reportCardRenderer.classPdf(schoolId, termId, classId, items, template);
    }
}

/* GET /report-cards/templates: the picker (staff only). */
export class ListTemplatesUseCase {
    constructor(private readonly d: Dependencies) {}
    async execute(schoolId: string, access: Access) {
        if (isFamily(access)) throw reportCardErrors.notAllowed("see the report card templates");
        return this.d.reportCardRenderer.templates(schoolId);
    }
}

/* GET /report-cards/template-preview?template=: a sample report card in the school's own name, logo and colours (staff only). */
export class TemplatePreviewUseCase {
    constructor(private readonly d: Dependencies) {}
    async execute(schoolId: string, access: Access, template?: string) {
        if (isFamily(access)) throw reportCardErrors.notAllowed("preview report card templates");
        const r = await this.d.reportCardRenderer.sample(schoolId, template);
        return { template: r.template, fellBack: r.fellBack, html: this.d.reportCardRenderer.html(r.template, r.data) };
    }
}
