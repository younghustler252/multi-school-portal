import type { ISchoolRepository } from "../../school/repositories/school.repository";
import type { ISchoolSettingsRepository } from "../../school-settings/repositories/school-settings.repository";
import type { PdfGeneratorService } from "../../../infrastructure/pdf/pdf-generator.service";
import { ReportCardTemplateData, ReportCardTemplateName, REPORT_CARD_TEMPLATES, TEMPLATE_CATALOG } from "../../../infrastructure/pdf/report-card.html";
import { CardSnapshot } from "../domain/report-card.policy";
import { reportCardErrors } from "../domain/report-cards.errors";
import { AppError } from "../../../shared/errors/domain.errors";
import { PdfCacheService, pdfHash } from "./pdf-cache.service";
import { currentRenderVersion } from "../../../infrastructure/pdf/render-versions";
import type { BrandingData } from "../repositories/report-snapshots.repository";

interface Dependencies {
    schoolRepository: ISchoolRepository; schoolSettingsRepository: ISchoolSettingsRepository; pdfGeneratorService: PdfGeneratorService;
    entitlementsService: { checkFeature(schoolId: string, key: string): Promise<{ allowed: boolean }> };
    allowedImageHosts: string[];
    pdfCacheService: PdfCacheService;
}
type Settings = Awaited<ReturnType<ISchoolSettingsRepository["find"]>>;

/** How a released revision looks, as frozen at its release (W2). When present it replaces every live read of branding, settings and plan features. */
export interface FrozenPresentation { templateKey: ReportCardTemplateName; renderVersion: string; ctx: Pick<ReportCardTemplateData, "school" | "branding" | "letterhead"> }
const NO_LIVE_BRANDING = { schoolUpdatedAt: null, settingsUpdatedAt: null };

export function frozenPresentation(template: { templateKey: string; renderVersion: string }, b: BrandingData): FrozenPresentation {
    const key = (REPORT_CARD_TEMPLATES as readonly string[]).includes(template.templateKey) ? (template.templateKey as ReportCardTemplateName) : "classic";
    return { templateKey: key, renderVersion: template.renderVersion, ctx: { school: b.school, branding: b.branding, letterhead: b.letterhead ?? undefined } };
}

/** What the templates print, taken ONLY from the frozen snapshot and the remarks (never from live sheets). */
export function templateDataFor(
    snap: CardSnapshot, remarks: { teacherRemark: string | null; principalRemark: string | null }, ctx: Pick<ReportCardTemplateData, "school" | "branding" | "letterhead">, draft: boolean,
): ReportCardTemplateData {
    const r = snap.result;
    return {
        school: ctx.school, branding: ctx.branding, letterhead: ctx.letterhead, draft,
        student: { firstName: snap.student.firstName, lastName: snap.student.lastName, admissionNumber: snap.student.admissionNumber, photoUrl: null, gender: snap.student.gender },
        className: snap.class.name, sessionName: snap.session, termName: snap.term,
        subjects: r.subjects.map(s => ({ subjectName: s.subjectName, teacher: s.teacher, parts: s.parts, total: s.total, grade: s.grade, remark: s.remark, isPass: s.isPass, position: s.position, outOf: s.outOf })),
        missingSubjects: r.missing.map(m => m.subjectName),
        totalScore: r.totalScore, averageScore: r.averageScore, overallGrade: r.overallGrade ? { grade: r.overallGrade.grade, remark: r.overallGrade.remark } : null,
        position: r.position, totalStudents: r.outOf || null, attendance: snap.attendance,
        teacherRemark: remarks.teacherRemark, principalRemark: remarks.principalRemark,
    };
}

/** A realistic example for the template picker (the school's own name, logo and colours, a made-up student). */
export function sampleData(ctx: Pick<ReportCardTemplateData, "school" | "branding" | "letterhead">): ReportCardTemplateData {
    const names = ["Mathematics", "English Language", "Basic Science", "Social Studies", "Civic Education", "Computer Studies", "Agricultural Science", "Christian Religious Studies"];
    const scores: Array<[number, number]> = [[36, 52], [31, 49], [34, 55], [29, 44], [33, 50], [38, 57], [27, 38], [30, 41]];
    const grade = (t: number) => (t >= 70 ? ["A", "Excellent"] : t >= 60 ? ["B", "Very good"] : t >= 50 ? ["C", "Good"] : ["D", "Fair"]);
    const subjects = names.map((n, i) => {
        const [ca, ex] = scores[i]; const total = ca + ex; const [g, remark] = grade(total);
        return { subjectName: n, teacher: null, parts: [{ position: 1, name: "CA", maxScore: 40, score: ca, absent: false }, { position: 2, name: "Exam", maxScore: 60, score: ex, absent: false }], total, grade: g, remark, isPass: true, position: (i % 5) + 1, outOf: 32 };
    });
    const totalScore = subjects.reduce((n, s) => n + s.total, 0);
    return {
        ...ctx, draft: false,
        student: { firstName: "Tolu", lastName: "Adeyemi", admissionNumber: "ADM/2026/014", photoUrl: null, gender: "female" },
        className: "JSS 2", sessionName: "2026/2027", termName: "First Term",
        subjects, missingSubjects: [], totalScore, averageScore: Math.round((totalScore / subjects.length) * 100) / 100,
        overallGrade: { grade: "B", remark: "Very good" }, position: 4, totalStudents: 32,
        attendance: { marked: 60, present: 56, absent: 3, late: 1, excused: 0 },
        teacherRemark: "Tolu is hardworking and polite. Keep it up.", principalRemark: "A very good result. Well done.",
    };
}

/*
| Turns a card (or a sample) into HTML or a PDF with the right template.
| Which template: the one asked for (staff only) or the school's own setting. The letterhead template needs a letterhead image AND the plan feature
| report_cards.letterhead: asked for explicitly without them it is refused with a reason; saved as the default but no longer available (plan
| downgrade) it quietly falls back to classic so printing never stops.
*/
export class ReportCardRenderer {
    constructor(private readonly d: Dependencies) {}

    private async context(schoolId: string) {
        const [school, settings] = await Promise.all([this.d.schoolRepository.findById(schoolId), this.d.schoolSettingsRepository.find()]);
        const ctx: Pick<ReportCardTemplateData, "school" | "branding" | "letterhead"> = {
            school: { name: school?.name ?? "School", logoUrl: school?.logoUrl ?? null, motto: settings?.motto ?? null, address: settings?.address ?? null },
            branding: { primaryColor: settings?.primaryColor ?? "#299447", secondaryColor: settings?.secondaryColor ?? null, stampUrl: settings?.stamp ?? null, signatureUrl: settings?.signature ?? null },
            letterhead: settings?.reportCardLetterheadUrl ? { imageUrl: settings.reportCardLetterheadUrl, contentTopMm: settings.letterheadContentTopMm ?? 50, contentBottomMm: settings.letterheadContentBottomMm ?? 30 } : undefined,
        };
        const brandingVersion = {
            schoolUpdatedAt: (school as { updatedAt?: Date | null } | null)?.updatedAt ?? null,
            settingsUpdatedAt: (settings as { updatedAt?: Date | null } | null)?.updatedAt ?? null,
        };
        return { ctx, settings, brandingVersion };
    }

    private async letterheadProblem(schoolId: string, settings: Settings): Promise<string | null> {
        if (!settings?.reportCardLetterheadUrl) return "Upload your letterhead in School Settings first";
        if (!(await this.d.entitlementsService.checkFeature(schoolId, "report_cards.letterhead")).allowed) return "Your plan does not include a custom letterhead";
        return null;
    }

    async resolve(schoolId: string, requested: string | undefined, settings: Settings): Promise<{ name: ReportCardTemplateName; fellBack: boolean }> {
        const saved = settings?.reportCardTemplate as string | undefined;
        const wanted = (requested ?? saved ?? "classic") as string;
        const name = (REPORT_CARD_TEMPLATES as readonly string[]).includes(wanted) ? (wanted as ReportCardTemplateName) : "classic";
        if (name === "custom_letterhead") {
            const problem = await this.letterheadProblem(schoolId, settings);
            if (problem) { if (requested) throw reportCardErrors.templateUnavailable(problem); return { name: "classic", fellBack: true }; }
        }
        return { name, fellBack: false };
    }

    async cardHtml(schoolId: string, snap: CardSnapshot, remarks: { teacherRemark: string | null; principalRemark: string | null }, draft: boolean, requested?: string, frozen?: FrozenPresentation | null) {
        if (frozen && !requested) return { template: frozen.templateKey, renderVersion: frozen.renderVersion, fellBack: false, data: templateDataFor(snap, remarks, frozen.ctx, draft) };
        const { ctx, settings } = await this.context(schoolId);
        const t = await this.resolve(schoolId, requested, settings);
        return { template: t.name, renderVersion: currentRenderVersion(), fellBack: t.fellBack, data: templateDataFor(snap, remarks, ctx, draft) };
    }

    /**
     * Render (or return cached) a single card PDF.
     * @param schoolId  needed for the cache folder path
     * @param termId    needed for the cache folder path
     * @param cardId    needed for the cache folder path
     */
    async cardPdf(
        schoolId: string, termId: string, cardId: string,
        snap: CardSnapshot, remarks: { teacherRemark: string | null; principalRemark: string | null },
        draft: boolean, requested?: string, frozen?: FrozenPresentation | null,
    ): Promise<{ buffer: Buffer; cached: boolean }> {
        const folder = `schools/${schoolId}/report-cards/${termId}/single/${cardId}`;
        if (frozen && !requested) {
            const data = templateDataFor(snap, remarks, frozen.ctx, draft);
            return this.d.pdfCacheService.getSingle(folder, pdfHash(frozen.templateKey, data, NO_LIVE_BRANDING, frozen.renderVersion), () => this.d.pdfGeneratorService.generateReportCardPdf(frozen.templateKey, data, this.d.allowedImageHosts, frozen.renderVersion));
        }
        const { ctx, settings, brandingVersion } = await this.context(schoolId);
        const t = await this.resolve(schoolId, requested, settings);
        const data = templateDataFor(snap, remarks, ctx, draft);
        const hash = pdfHash(t.name, data, brandingVersion);
        return this.d.pdfCacheService.getSingle(folder, hash, () =>
            this.d.pdfGeneratorService.generateReportCardPdf(t.name, data, this.d.allowedImageHosts),
        );
    }

    /** Turns class PDF items into one section per distinct look (frozen pair, or live for drafts and pre-W2 releases), the hash and the cache folder, WITHOUT rendering. */
    private async classPdfPlan(
        schoolId: string, termId: string, classId: string,
        items: Array<{ snap: CardSnapshot; remarks: { teacherRemark: string | null; principalRemark: string | null }; draft: boolean; frozen?: FrozenPresentation | null }>,
        requested?: string,
    ) {
        const needsLive = items.some(i => !i.frozen || requested);
        const live = needsLive ? await this.context(schoolId) : null;
        const liveTemplate = live ? await this.resolve(schoolId, requested, live.settings) : null;
        const sections: Array<{ templateName: ReportCardTemplateName; dataList: ReportCardTemplateData[]; look: string }> = [];
        const versions = new Set<string>();
        for (const i of items) {
            const useFrozen = i.frozen && !requested;
            const templateName = useFrozen ? i.frozen!.templateKey : liveTemplate!.name;
            const version = useFrozen ? i.frozen!.renderVersion : currentRenderVersion();
            versions.add(version);
            const look = useFrozen ? `${version}:${templateName}:${JSON.stringify(i.frozen!.ctx)}` : `live:${templateName}`;
            const data = templateDataFor(i.snap, i.remarks, useFrozen ? i.frozen!.ctx : live!.ctx, i.draft);
            const last = sections[sections.length - 1];
            if (last && last.look === look) last.dataList.push(data); else sections.push({ templateName, dataList: [data], look });
        }
        // One document is printed by one renderer. Like the mixed-letterhead case, a class spanning renderer versions is refused rather than printed with the wrong one.
        if (versions.size > 1) throw new AppError("This class has report cards released under different layouts, so they cannot be printed as one PDF. Download them one at a time", 409, true, "REPORT_PDF_MIXED_LAYOUTS");
        const [renderVersion] = versions;
        const hash = pdfHash(sections[0].templateName, sections.length === 1 ? sections[0].dataList : sections.map(s => ({ t: s.templateName, d: s.dataList })), live ? live.brandingVersion : NO_LIVE_BRANDING, renderVersion);
        const folder = `schools/${schoolId}/report-cards/${termId}/classes/${classId}`;
        return { templateName: sections[0].templateName, sections, hash, folder, renderVersion };
    }

    /** Is this exact class PDF already cached? Never renders (safe to call on the request path). */
    async classPdfKey(
        schoolId: string, termId: string, classId: string,
        items: Array<{ snap: CardSnapshot; remarks: { teacherRemark: string | null; principalRemark: string | null }; draft: boolean; frozen?: FrozenPresentation | null }>,
        requested?: string,
    ): Promise<{ hash: string; folder: string; templateName: string }> {
        const { hash, folder, templateName } = await this.classPdfPlan(schoolId, termId, classId, items, requested);
        return { hash, folder, templateName };
    }

    /**
     * Render (or return cached) a whole-class PDF.
     * @param schoolId   cache folder
     * @param termId     cache folder
     * @param classId    cache folder
     * @param items      rows to include: snap + remarks + whether that card is still a draft, for each card
     */
    async classPdf(
        schoolId: string, termId: string, classId: string,
        items: Array<{ snap: CardSnapshot; remarks: { teacherRemark: string | null; principalRemark: string | null }; draft: boolean; frozen?: FrozenPresentation | null }>,
        requested?: string,
    ): Promise<{ buffer: Buffer; cached: boolean }> {
        const { sections, hash, folder, renderVersion } = await this.classPdfPlan(schoolId, termId, classId, items, requested);
        return this.d.pdfCacheService.getClass(folder, hash, () => sections.length === 1
            ? this.d.pdfGeneratorService.generateReportCardsPdf(sections[0].templateName, sections[0].dataList, this.d.allowedImageHosts, renderVersion)
            : this.d.pdfGeneratorService.generateReportCardSectionsPdf(sections.map(x => ({ templateName: x.templateName, list: x.dataList })), this.d.allowedImageHosts, renderVersion),
        );
    }

    /** The school's live look (no staff override), for a revision released before frozen snapshots existed. */
    async liveLook(schoolId: string): Promise<{ templateKey: ReportCardTemplateName; ctx: Pick<ReportCardTemplateData, "school" | "branding" | "letterhead"> }> {
        const { ctx, settings } = await this.context(schoolId);
        return { templateKey: (await this.resolve(schoolId, undefined, settings)).name, ctx };
    }

    html(template: ReportCardTemplateName, data: ReportCardTemplateData, renderVersion?: string): string { return this.d.pdfGeneratorService.html(template, data, renderVersion); }

    async sample(schoolId: string, requested?: string) {
        const { ctx, settings } = await this.context(schoolId);
        const t = await this.resolve(schoolId, requested, settings);
        return { template: t.name, fellBack: t.fellBack, data: sampleData(ctx) };
    }

    /** The picker: every template, whether this school can use it right now and why not, and which one is saved. */
    async templates(schoolId: string) {
        const { settings } = await this.context(schoolId);
        const saved = (settings?.reportCardTemplate as string | undefined) ?? "classic";
        const letterheadProblem = await this.letterheadProblem(schoolId, settings);
        return TEMPLATE_CATALOG.map(t => ({
            key: t.key, name: t.name, description: t.description, current: t.key === saved,
            available: t.key === "custom_letterhead" ? letterheadProblem === null : true,
            unavailableReason: t.key === "custom_letterhead" ? letterheadProblem : null,
        }));
    }
}
