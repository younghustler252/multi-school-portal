import { asClass, asFunction } from "awilix";
import { ReportDocumentsRepository } from "./repositories/report-documents.repository";
import { ReportExportsRepository } from "./repositories/report-exports.repository";
import { ReportExportService } from "./services/report-export.service";
import { ReportExportController } from "./controllers/report-export.controller";
import { TemplateAssignmentsUseCases } from "./usecases/template-assignments.usecases";
import { TemplateAssignmentsController } from "./controllers/template-assignments.controller";
import { reportPdfControls } from "./services/report-pdf-controls";
import { ReportDocumentService } from "./services/report-document.service";
import { RequestReportDocumentUseCase, ReportDocumentStatusUseCase, DownloadReportDocumentUseCase } from "./usecases/report-document.usecases";
import { ReportSnapshotsRepository } from "./repositories/report-snapshots.repository";
import { TemplateAssignmentsRepository } from "./repositories/template-assignments.repository";
import { ReportsClassPlaces } from "./services/class-places";
import { ReleaseSnapshotService } from "./services/release-snapshot.service";
import type { AwilixContainer } from "awilix";
import { PdfGeneratorService } from "../../infrastructure/pdf/pdf-generator.service";
import { ReportCardsRepository } from "./repositories/report-cards.repository";
import { ReportCardBuilder } from "./services/report-card-builder.service";
import { ReportCardNotifier } from "./services/report-card-notifier.service";
import { ListReportCardsUseCase, GetReportCardUseCase, ClassOverviewUseCase, ReportCardHistoryUseCase } from "./usecases/report-cards-read.usecases";
import { GenerateReportCardsUseCase } from "./usecases/generate-report-cards.usecase";
import { UpdateRemarksUseCase } from "./usecases/update-remarks.usecase";
import { ReportCardRevisionsRepository } from "./repositories/report-card-revisions.repository";
import { ReportCardLifecycleService } from "./services/report-card-lifecycle.service";
import { ReportCardReleaseService } from "./services/report-card-release.service";
import { PublishReportCardsUseCase, UnpublishReportCardsUseCase, AmendReportCardUseCase } from "./usecases/publish-report-cards.usecases";
import { ReportCardPdfUseCase, ReportCardPreviewUseCase, ListTemplatesUseCase, TemplatePreviewUseCase, ClassPdfUseCase, ClassPdfStatusUseCase, ClassPdfJobRunner, bullClassPdfQueue } from "./usecases/report-card-render.usecases";
import { ReportCardRenderer } from "./services/report-card-renderer.service";
import { PdfCacheService, SupabasePdfCacheStore } from "./services/pdf-cache.service";
import { env } from "../../config/env";
import { ClaimReviewUseCase, ApproveReviewUseCase, ReturnReviewUseCase, ReturnApprovedReviewUseCase, ReassignReviewUseCase, SubmitReviewUseCase, CorrectReviewUseCase, RecallReviewUseCase, ClarifyReviewUseCase, ListClarificationsUseCase } from "./usecases/review-actions.usecases";
import { DeskRepository } from "./repositories/desk.repository";
import { DeskOverviewUseCase, DeskQueueUseCase, ReviewWorkspaceUseCase } from "./usecases/desk.usecases";
import { ReportCardController } from "./controllers/report-card.controller";

/*
| REPORT CARDS CONTAINER.
| Requires: registerAudit (auditService), registerGradesSetup (gradesSheetsRepository), the notifications container
| (notificationDispatchService, channelPolicyService), the message templates container (messageTemplateService),
| the school container (schoolRepository) and the school settings container (schoolSettingsRepository), the foundation container (entitlementsService),
| the foundation container (accessService, used to load a reassignment target), registerShared (storageService, for the PDF cache).
*/
export const registerReportCards = (container: AwilixContainer): void => {
    container.register({
        pdfGeneratorService:          asClass(PdfGeneratorService).singleton(),
        reportCardsRepository:        asClass(ReportCardsRepository).scoped(),
        reportCardRevisionsRepository: asClass(ReportCardRevisionsRepository).scoped(),
        reportSnapshotsRepository:    asClass(ReportSnapshotsRepository).scoped(),
        templateAssignmentsRepository: asClass(TemplateAssignmentsRepository).scoped(),
        reportsClassPlaces:           asClass(ReportsClassPlaces).scoped(),
        releaseSnapshotService:       asClass(ReleaseSnapshotService).scoped(),
        reportCardLifecycleService:   asClass(ReportCardLifecycleService).scoped(),   // also used by the grades module when a mark sheet is reopened (PD-10)
        reportCardReleaseService:     asClass(ReportCardReleaseService).scoped(),
        amendReportCardUseCase:       asClass(AmendReportCardUseCase).scoped(),
        reportCardBuilder:            asClass(ReportCardBuilder).scoped(),
        reportCardNotifier:           asClass(ReportCardNotifier).scoped(),
        listReportCardsUseCase:       asClass(ListReportCardsUseCase).scoped(),
        getReportCardUseCase:         asClass(GetReportCardUseCase).scoped(),
        reportCardHistoryUseCase:     asClass(ReportCardHistoryUseCase).scoped(),
        classOverviewUseCase:         asClass(ClassOverviewUseCase).scoped(),
        generateReportCardsUseCase:   asClass(GenerateReportCardsUseCase).scoped(),
        updateRemarksUseCase:         asClass(UpdateRemarksUseCase).scoped(),
        publishReportCardsUseCase:    asClass(PublishReportCardsUseCase).scoped(),
        unpublishReportCardsUseCase:  asClass(UnpublishReportCardsUseCase).scoped(),
        allowedImageHosts:            asFunction(() => [new URL(env.supabase.url).hostname]).singleton(),   // the only host printed pages may load images from
        pdfCacheStore:                asFunction(({ storageService }) => new SupabasePdfCacheStore(storageService)).singleton(),
        pdfCacheService:              asFunction(({ pdfCacheStore }) => new PdfCacheService(pdfCacheStore)).singleton(),
        reportCardRenderer:           asClass(ReportCardRenderer).scoped(),
        reportCardPdfUseCase:         asClass(ReportCardPdfUseCase).scoped(),
        reportCardPreviewUseCase:     asClass(ReportCardPreviewUseCase).scoped(),
        listTemplatesUseCase:         asClass(ListTemplatesUseCase).scoped(),
        templatePreviewUseCase:       asClass(TemplatePreviewUseCase).scoped(),
        classPdfQueue:                asFunction(bullClassPdfQueue).singleton(),
        controls:                     asFunction(() => reportPdfControls()).singleton(),
        reportDocumentsRepository:    asClass(ReportDocumentsRepository).scoped(),
        documentQueue:                asFunction(() => ({ async enqueue(jobId: string, job: import("./services/report-document.service").DocumentJob) { const { enqueueReportDocument } = await import("../../infrastructure/jobs/queues/report-document.queue"); return enqueueReportDocument(jobId, job); } })).singleton(),
        documentStore:                asFunction(({ storageService }) => ({ put: (path: string, bytes: Buffer) => storageService.putAt(path, bytes, "application/pdf"), get: (path: string) => storageService.download(path), remove: (path: string) => storageService.deleteMany([path]) })).singleton(),
        documentRender:               asFunction(({ pdfGeneratorService, allowedImageHosts }) => ({ render: (key: string, data: never, renderVersion: string) => pdfGeneratorService.generateReportCardPdf(key, data, allowedImageHosts, renderVersion) })).singleton(),
        liveContext:                  asFunction(({ reportCardRenderer }) => ({ context: (schoolId: string) => reportCardRenderer.liveLook(schoolId) })).scoped(),
        templateAssignmentsUseCases:  asClass(TemplateAssignmentsUseCases).scoped(),
        templateAssignmentsController: asClass(TemplateAssignmentsController).scoped(),
        reportExportsRepository:      asClass(ReportExportsRepository).scoped(),
        exportStore:                  asFunction(({ storageService }) => ({ put: (path: string, bytes: Buffer, mimetype: string) => storageService.putAt(path, bytes, mimetype), get: (path: string) => storageService.download(path), remove: (paths: string[]) => storageService.deleteMany(paths), list: (folder: string) => storageService.listAll(folder), signedUrl: (path: string, filename: string, seconds: number) => storageService.getDownloadUrl(path, filename, undefined, seconds) })).singleton(),
        exportDispatch:               asFunction(() => ({ enqueue: (job: import("./services/export-dispatcher").ExportJob) => require("../../infrastructure/jobs/export-dispatch").getExportDispatcher().enqueue(job) })).singleton(),
        reportExportService:          asClass(ReportExportService).scoped(),
        reportExportController:       asClass(ReportExportController).scoped(),
        reportDocumentService:        asClass(ReportDocumentService).scoped(),
        requestReportDocumentUseCase: asClass(RequestReportDocumentUseCase).scoped(),
        reportDocumentStatusUseCase:  asClass(ReportDocumentStatusUseCase).scoped(),
        downloadReportDocumentUseCase: asClass(DownloadReportDocumentUseCase).scoped(),
        classPdfUseCase:              asClass(ClassPdfUseCase).scoped(),
        classPdfStatusUseCase:        asClass(ClassPdfStatusUseCase).scoped(),
        classPdfJobRunner:            asClass(ClassPdfJobRunner).scoped(),   // resolved by the worker, not by any route
        claimReviewUseCase:           asClass(ClaimReviewUseCase).scoped(),
        approveReviewUseCase:         asClass(ApproveReviewUseCase).scoped(),
        returnReviewUseCase:          asClass(ReturnReviewUseCase).scoped(),
        returnApprovedReviewUseCase:  asClass(ReturnApprovedReviewUseCase).scoped(),
        reassignReviewUseCase:        asClass(ReassignReviewUseCase).scoped(),
        submitReviewUseCase:          asClass(SubmitReviewUseCase).scoped(),
        correctReviewUseCase:         asClass(CorrectReviewUseCase).scoped(),
        recallReviewUseCase:          asClass(RecallReviewUseCase).scoped(),
        clarifyReviewUseCase:         asClass(ClarifyReviewUseCase).scoped(),
        listClarificationsUseCase:    asClass(ListClarificationsUseCase).scoped(),
        deskRepository:               asClass(DeskRepository).scoped(),
        deskOverviewUseCase:          asClass(DeskOverviewUseCase).scoped(),
        deskQueueUseCase:             asClass(DeskQueueUseCase).scoped(),
        reviewWorkspaceUseCase:       asClass(ReviewWorkspaceUseCase).scoped(),
        reportCardController:         asClass(ReportCardController).scoped(),
    });
};
