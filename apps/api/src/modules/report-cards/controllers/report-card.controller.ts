import { Request, Response, NextFunction } from "express";
import { ListReportCardsUseCase, GetReportCardUseCase, ClassOverviewUseCase, ReportCardHistoryUseCase } from "../usecases/report-cards-read.usecases";
import { GenerateReportCardsUseCase } from "../usecases/generate-report-cards.usecase";
import { UpdateRemarksUseCase } from "../usecases/update-remarks.usecase";
import { PublishReportCardsUseCase, UnpublishReportCardsUseCase } from "../usecases/publish-report-cards.usecases";
import { ReportCardPdfUseCase, ReportCardPreviewUseCase, ListTemplatesUseCase, TemplatePreviewUseCase, ClassPdfUseCase, ClassPdfStatusUseCase } from "../usecases/report-card-render.usecases";
import { ClaimReviewUseCase, ApproveReviewUseCase, ReturnReviewUseCase, ReturnApprovedReviewUseCase, ReassignReviewUseCase, SubmitReviewUseCase, CorrectReviewUseCase, RecallReviewUseCase, ClarifyReviewUseCase, ListClarificationsUseCase } from "../usecases/review-actions.usecases";
import { DeskOverviewUseCase, DeskQueueUseCase, ReviewWorkspaceUseCase } from "../usecases/desk.usecases";
import { sendSuccess } from "../../../shared/utils/api-response";
import { getAccess } from "../../../infrastructure/middleware/rbac.middleware";
import { RequestReportDocumentUseCase, ReportDocumentStatusUseCase, DownloadReportDocumentUseCase } from "../usecases/report-document.usecases";
import { CardParams, RevisionQuery, TemplateQuery, ListCardsQuery, OverviewQuery, GenerateDto, RemarksDto, PublishDto, UnpublishDto, ClassPdfQuery, ClassPdfJobParams, ReviewReturnDto, ReassignReviewDto, ReviewActionDto, DeskOverviewQuery, DeskQueueQuery, ClarifyReviewDto } from "../dtos/report-card.dto";
import { reportCardErrors } from "../domain/report-cards.errors";

interface Dependencies {
    listReportCardsUseCase: ListReportCardsUseCase; getReportCardUseCase: GetReportCardUseCase; reportCardHistoryUseCase: ReportCardHistoryUseCase; classOverviewUseCase: ClassOverviewUseCase;
    generateReportCardsUseCase: GenerateReportCardsUseCase; updateRemarksUseCase: UpdateRemarksUseCase;
    publishReportCardsUseCase: PublishReportCardsUseCase; unpublishReportCardsUseCase: UnpublishReportCardsUseCase; reportCardPdfUseCase: ReportCardPdfUseCase;
    reportCardPreviewUseCase: ReportCardPreviewUseCase; listTemplatesUseCase: ListTemplatesUseCase; templatePreviewUseCase: TemplatePreviewUseCase;
    classPdfUseCase: ClassPdfUseCase; classPdfStatusUseCase: ClassPdfStatusUseCase;
    claimReviewUseCase: ClaimReviewUseCase; approveReviewUseCase: ApproveReviewUseCase; returnReviewUseCase: ReturnReviewUseCase;
    returnApprovedReviewUseCase: ReturnApprovedReviewUseCase; reassignReviewUseCase: ReassignReviewUseCase;
    submitReviewUseCase: SubmitReviewUseCase; correctReviewUseCase: CorrectReviewUseCase; recallReviewUseCase: RecallReviewUseCase;
    clarifyReviewUseCase: ClarifyReviewUseCase; listClarificationsUseCase: ListClarificationsUseCase;
    requestReportDocumentUseCase: RequestReportDocumentUseCase; reportDocumentStatusUseCase: ReportDocumentStatusUseCase; downloadReportDocumentUseCase: DownloadReportDocumentUseCase;
    deskOverviewUseCase: DeskOverviewUseCase; deskQueueUseCase: DeskQueueUseCase; reviewWorkspaceUseCase: ReviewWorkspaceUseCase;
}

/* REPORT CARD CONTROLLER (school realm). The acting person comes ONLY from the verified session, never the body. */
const schoolIdOf = (req: Request): string => req.schoolId as string;
const tenantSchemaOf = (req: Request): string => req.tenantSchema as string;
const actorOf = (req: Request) => { if (!req.auth) throw reportCardErrors.notFound(); return { userId: req.auth.userId }; };
const idOf = (req: Request): string => CardParams.parse(req.params).id;

export class ReportCardController {
    constructor(private readonly d: Dependencies) {}

    list = async (req: Request, res: Response, next: NextFunction) => {
        try { const r = await this.d.listReportCardsUseCase.execute(ListCardsQuery.parse(req.query), getAccess(req)); res.status(200).json({ success: true, message: "Report cards retrieved successfully", data: r.data, meta: r.meta }); } catch (e) { next(e); }
    };
    deskOverview = async (req: Request, res: Response, next: NextFunction) => {
        try { sendSuccess(res, await this.d.deskOverviewUseCase.execute(DeskOverviewQuery.parse(req.query), getAccess(req)), "Report cards desk overview retrieved successfully"); } catch (e) { next(e); }
    };
    deskQueue = async (req: Request, res: Response, next: NextFunction) => {
        try { const r = await this.d.deskQueueUseCase.execute(DeskQueueQuery.parse(req.query), getAccess(req)); res.status(200).json({ success: true, message: "Report cards desk queue retrieved successfully", data: r.data, meta: r.meta }); } catch (e) { next(e); }
    };
    reviewWorkspace = async (req: Request, res: Response, next: NextFunction) => {
        try { sendSuccess(res, await this.d.reviewWorkspaceUseCase.execute(idOf(req), getAccess(req)), "Review workspace retrieved successfully"); } catch (e) { next(e); }
    };
    overview = async (req: Request, res: Response, next: NextFunction) => {
        try { sendSuccess(res, await this.d.classOverviewUseCase.execute(OverviewQuery.parse(req.query), getAccess(req)), "Class report card overview retrieved successfully"); } catch (e) { next(e); }
    };
    get = async (req: Request, res: Response, next: NextFunction) => {
        try { sendSuccess(res, await this.d.getReportCardUseCase.execute(idOf(req), getAccess(req), RevisionQuery.parse(req.query).revision), "Report card retrieved successfully"); } catch (e) { next(e); }
    };
    history = async (req: Request, res: Response, next: NextFunction) => {
        try { sendSuccess(res, await this.d.reportCardHistoryUseCase.execute(idOf(req), getAccess(req)), "Report card history retrieved successfully"); } catch (e) { next(e); }
    };
    generate = async (req: Request, res: Response, next: NextFunction) => {
        try { sendSuccess(res, await this.d.generateReportCardsUseCase.execute(GenerateDto.parse(req.body), schoolIdOf(req), getAccess(req), actorOf(req)), "Report cards generated"); } catch (e) { next(e); }
    };
    remarks = async (req: Request, res: Response, next: NextFunction) => {
        try { sendSuccess(res, await this.d.updateRemarksUseCase.execute(idOf(req), RemarksDto.parse(req.body), schoolIdOf(req), getAccess(req), actorOf(req)), "Remarks saved"); } catch (e) { next(e); }
    };
    publish = async (req: Request, res: Response, next: NextFunction) => {
        try { sendSuccess(res, await this.d.publishReportCardsUseCase.execute(PublishDto.parse(req.body), schoolIdOf(req), getAccess(req), actorOf(req)), "Report cards published"); } catch (e) { next(e); }
    };
    unpublish = async (req: Request, res: Response, next: NextFunction) => {
        try { sendSuccess(res, await this.d.unpublishReportCardsUseCase.execute(UnpublishDto.parse(req.body), schoolIdOf(req), getAccess(req), actorOf(req)), "Report cards taken back to draft"); } catch (e) { next(e); }
    };
    claimReview = async (req: Request, res: Response, next: NextFunction) => {
        try { ReviewActionDto.parse(req.body ?? {}); sendSuccess(res, await this.d.claimReviewUseCase.execute(idOf(req), getAccess(req), actorOf(req)), "Review started"); } catch (e) { next(e); }
    };
    approveReview = async (req: Request, res: Response, next: NextFunction) => {
        try { ReviewActionDto.parse(req.body ?? {}); sendSuccess(res, await this.d.approveReviewUseCase.execute(idOf(req), getAccess(req), actorOf(req)), "Report card approved"); } catch (e) { next(e); }
    };
    returnReview = async (req: Request, res: Response, next: NextFunction) => {
        try { sendSuccess(res, await this.d.returnReviewUseCase.execute(idOf(req), ReviewReturnDto.parse(req.body), getAccess(req), actorOf(req)), "Report card returned for correction"); } catch (e) { next(e); }
    };
    returnApprovedReview = async (req: Request, res: Response, next: NextFunction) => {
        try { sendSuccess(res, await this.d.returnApprovedReviewUseCase.execute(idOf(req), ReviewReturnDto.parse(req.body), getAccess(req), actorOf(req)), "Approved report card returned for correction"); } catch (e) { next(e); }
    };
    reassignReview = async (req: Request, res: Response, next: NextFunction) => {
        try { sendSuccess(res, await this.d.reassignReviewUseCase.execute(idOf(req), ReassignReviewDto.parse(req.body), getAccess(req), actorOf(req)), "Review reassigned"); } catch (e) { next(e); }
    };
    submitReview = async (req: Request, res: Response, next: NextFunction) => {
        try { ReviewActionDto.parse(req.body ?? {}); sendSuccess(res, await this.d.submitReviewUseCase.execute(idOf(req), getAccess(req), actorOf(req)), "Report card submitted for review"); } catch (e) { next(e); }
    };
    correctReview = async (req: Request, res: Response, next: NextFunction) => {
        try { ReviewActionDto.parse(req.body ?? {}); sendSuccess(res, await this.d.correctReviewUseCase.execute(idOf(req), getAccess(req), actorOf(req)), "Correction started"); } catch (e) { next(e); }
    };
    recallReview = async (req: Request, res: Response, next: NextFunction) => {
        try { ReviewActionDto.parse(req.body ?? {}); sendSuccess(res, await this.d.recallReviewUseCase.execute(idOf(req), getAccess(req), actorOf(req)), "Report card taken back"); } catch (e) { next(e); }
    };
    clarifyReview = async (req: Request, res: Response, next: NextFunction) => {
        try { sendSuccess(res, await this.d.clarifyReviewUseCase.execute(idOf(req), ClarifyReviewDto.parse(req.body), getAccess(req), actorOf(req)), "Message added to the review"); } catch (e) { next(e); }
    };
    clarifications = async (req: Request, res: Response, next: NextFunction) => {
        try { sendSuccess(res, await this.d.listClarificationsUseCase.execute(idOf(req), getAccess(req), actorOf(req)), "Review messages retrieved successfully"); } catch (e) { next(e); }
    };
    pdf = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const r = await this.d.reportCardPdfUseCase.execute(idOf(req), schoolIdOf(req), getAccess(req), TemplateQuery.parse(req.query).template, { userId: req.auth?.userId ?? null });
            if ("pending" in r) { sendSuccess(res.status(202), { state: r.state }, "Your report card PDF is being prepared"); return; }
            const { buffer, filename } = r;
            res.setHeader("Content-Type", "application/pdf");
            res.setHeader("Content-Disposition", `inline; filename="${filename}"`);
            res.status(200).send(buffer);
        } catch (e) { next(e); }
    };
    requestDocument = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const r = await this.d.requestReportDocumentUseCase.execute(idOf(req), schoolIdOf(req), getAccess(req), { userId: req.auth?.userId ?? null }, RevisionQuery.parse(req.query).revision);
            sendSuccess(res.status(r.state === "ready" ? 200 : 202), { state: r.state }, r.state === "ready" ? "Your report card PDF is ready" : "Your report card PDF is being prepared");
        } catch (e) { next(e); }
    };
    documentStatus = async (req: Request, res: Response, next: NextFunction) => {
        try { sendSuccess(res, await this.d.reportDocumentStatusUseCase.execute(idOf(req), getAccess(req), RevisionQuery.parse(req.query).revision), "Report card PDF status"); } catch (e) { next(e); }
    };
    downloadDocument = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const { buffer, filename } = await this.d.downloadReportDocumentUseCase.execute(idOf(req), getAccess(req), RevisionQuery.parse(req.query).revision);
            res.setHeader("Content-Type", "application/pdf");
            res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
            res.status(200).send(buffer);
        } catch (e) { next(e); }
    };
    preview = async (req: Request, res: Response, next: NextFunction) => {
        try { sendSuccess(res, await this.d.reportCardPreviewUseCase.execute(idOf(req), schoolIdOf(req), getAccess(req), TemplateQuery.parse(req.query).template), "Report card preview"); } catch (e) { next(e); }
    };
    templates = async (req: Request, res: Response, next: NextFunction) => {
        try { sendSuccess(res, await this.d.listTemplatesUseCase.execute(schoolIdOf(req), getAccess(req)), "Report card templates retrieved successfully"); } catch (e) { next(e); }
    };
    templatePreview = async (req: Request, res: Response, next: NextFunction) => {
        try { sendSuccess(res, await this.d.templatePreviewUseCase.execute(schoolIdOf(req), getAccess(req), TemplateQuery.parse(req.query).template), "Template preview"); } catch (e) { next(e); }
    };
    /** A cache hit answers with the PDF. A miss answers 202 with a job id to poll at GET /class-pdf/status/:jobId; repeat this same request once it is done. */
    classPdf = async (req: Request, res: Response, next: NextFunction) => {
        try {
            const r = await this.d.classPdfUseCase.execute(ClassPdfQuery.parse(req.query), schoolIdOf(req), tenantSchemaOf(req), getAccess(req));
            if (r.status === "ready") {
                res.setHeader("Content-Type", "application/pdf");
                res.setHeader("Content-Disposition", `inline; filename="${r.filename}"`);
                res.status(200).send(r.buffer);
                return;
            }
            sendSuccess(res, { status: "queued", jobId: r.jobId, filename: r.filename, cardCount: r.cardCount, pollUrl: `/report-cards/class-pdf/status/${r.jobId}` }, "Report card PDFs are being prepared", 202);
        } catch (e) { next(e); }
    };
    classPdfStatus = async (req: Request, res: Response, next: NextFunction) => {
        try { sendSuccess(res, await this.d.classPdfStatusUseCase.execute(ClassPdfJobParams.parse(req.params).jobId, schoolIdOf(req), tenantSchemaOf(req), getAccess(req)), "Class PDF job status"); } catch (e) { next(e); }
    };
}
