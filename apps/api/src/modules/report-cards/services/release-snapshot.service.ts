import type { ISchoolRepository } from "../../school/repositories/school.repository";
import type { ISchoolSettingsRepository } from "../../school-settings/repositories/school-settings.repository";
import { REPORT_CARD_TEMPLATES, ReportCardTemplateName } from "../../../infrastructure/pdf/report-card.html";
import type { ReportsClassPlaces } from "./class-places";
import { BrandingData, ReportSnapshotsRepository } from "../repositories/report-snapshots.repository";
import type { TemplateAssignmentsRepository } from "../repositories/template-assignments.repository";
import { resolveTemplateKey } from "../domain/template-resolution";
import { currentRenderVersion } from "../../../infrastructure/pdf/render-versions";

interface Dependencies {
	schoolRepository: ISchoolRepository; schoolSettingsRepository: ISchoolSettingsRepository;
	reportSnapshotsRepository: ReportSnapshotsRepository; templateAssignmentsRepository: TemplateAssignmentsRepository;
	reportsClassPlaces: ReportsClassPlaces;
	entitlementsService: { checkFeature(schoolId: string, key: string): Promise<{ allowed: boolean }> };
}

export interface FrozenIds { templateVersionId: string; brandingSnapshotId: string }
export interface PreparedRelease { schoolId: string; branding: BrandingData; settingsTemplate: string; letterheadUsable: boolean }

/*
| W2: FREEZE HOW A RELEASED REPORT LOOKS, at release, for revisions released from now on (no backfill, D4).
| prepare() reads the school (public schema) and its settings BEFORE the release transaction opens; capture() runs INSIDE it and only writes
| two immutable, deduplicated rows. Resolution: assignment (class, level, branch) else the school default else classic; a letterhead template that cannot be
| used (no image, or the plan has no letterhead feature) falls back to classic, as live printing does. A later settings or assignment change never touches a released revision.
*/
export class ReleaseSnapshotService {
	constructor(private readonly d: Dependencies) {}

	async prepare(schoolId: string): Promise<PreparedRelease> {
		const [school, settings] = await Promise.all([this.d.schoolRepository.findById(schoolId), this.d.schoolSettingsRepository.find()]);
		const branding: BrandingData = {
			school: { name: school?.name ?? "School", logoUrl: school?.logoUrl ?? null, motto: settings?.motto ?? null, address: settings?.address ?? null },
			branding: { primaryColor: settings?.primaryColor ?? "#299447", secondaryColor: settings?.secondaryColor ?? null, stampUrl: settings?.stamp ?? null, signatureUrl: settings?.signature ?? null },
			letterhead: settings?.reportCardLetterheadUrl ? { imageUrl: settings.reportCardLetterheadUrl, contentTopMm: settings.letterheadContentTopMm ?? 50, contentBottomMm: settings.letterheadContentBottomMm ?? 30 } : null,
		};
		const usable = !!settings?.reportCardLetterheadUrl && (await this.d.entitlementsService.checkFeature(schoolId, "report_cards.letterhead")).allowed;
		return { schoolId, branding, settingsTemplate: (settings?.reportCardTemplate as string | undefined) ?? "classic", letterheadUsable: usable };
	}

	async capture(p: PreparedRelease, classId: string, termId: string): Promise<FrozenIds & { templateKey: ReportCardTemplateName; source: string }> {
		const place = await this.d.reportsClassPlaces.placeOf(classId);
		const { key, source } = resolveTemplateKey(await this.d.templateAssignmentsRepository.list(), place, termId, p.settingsTemplate);
		let templateKey = ((REPORT_CARD_TEMPLATES as readonly string[]).includes(key) ? key : "classic") as ReportCardTemplateName;
		if (templateKey === "custom_letterhead" && !p.letterheadUsable) templateKey = "classic";
		const repo = this.d.reportSnapshotsRepository;
		const brandingSnapshotId = await repo.ensureBranding(p.branding);
		const templateVersionId = await repo.ensureTemplateVersion(templateKey, currentRenderVersion(), {});
		return { templateVersionId, brandingSnapshotId, templateKey, source };
	}
}
