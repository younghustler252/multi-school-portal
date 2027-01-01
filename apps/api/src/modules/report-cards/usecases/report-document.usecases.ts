import type { Access } from "../../../foundation/access.service";
import { TenantContext } from "../../../infrastructure/database/prisma/tenant.context";
import type { ReportCardsRepository } from "../repositories/report-cards.repository";
import type { ReportCardRevisionsRepository, RevisionRow } from "../repositories/report-card-revisions.repository";
import { CARD_INCLUDE, snapshotOf } from "../repositories/card-table";
import { cardsViewWhere } from "../services/report-card-scope";
import { reportCardErrors } from "../domain/report-cards.errors";
import type { ReportDocumentService } from "../services/report-document.service";

interface Deps { reportCardsRepository: ReportCardsRepository; reportCardRevisionsRepository: ReportCardRevisionsRepository; reportDocumentService: ReportDocumentService }

/**
 * The card the caller may see, and one of its released revisions: the current one, or the released/superseded one asked for by number (same rules as viewing it).
 * A card with no current release (withdrawn) has none. Anything else is the usual indistinguishable not-found.
 */
export async function releasedFor(d: Pick<Deps, "reportCardsRepository" | "reportCardRevisionsRepository">, id: string, access: Access, revisionNumber?: number) {
	const row = await d.reportCardsRepository.cards.findFirst({ where: { AND: [{ id }, cardsViewWhere(access)] }, include: CARD_INCLUDE });
	if (!row) throw reportCardErrors.notFound();
	const current = (await d.reportCardRevisionsRepository.currentReleased([row.id])).get(row.id);
	if (!current) throw reportCardErrors.notFound();
	const revision = revisionNumber === undefined || revisionNumber === current.revisionNumber ? current : await d.reportCardRevisionsRepository.releasedRevisionNumbered(row.id, revisionNumber);
	if (!revision || revision.reportCardId !== row.id) throw reportCardErrors.notFound();
	return { row, revision };
}

export const documentFilename = (row: { student: { firstName: string; lastName: string } }, revision: RevisionRow): string => {
	const snap = snapshotOf(revision);
	const safe = `${row.student.firstName}-${row.student.lastName}-${snap?.term ?? "term"}`.replace(/[^A-Za-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
	return `${safe || "report-card"}.pdf`;
};

/* POST /report-cards/:id/document (plan feature report_cards.pdf on the route): asks for the issued PDF of the current released revision, or of ?revision=n. 200 ready, 202 pending. */
export class RequestReportDocumentUseCase {
	constructor(private readonly d: Deps) {}
	async execute(id: string, schoolId: string, access: Access, actor: { userId: string | null }, revisionNumber?: number) {
		const { revision } = await releasedFor(this.d, id, access, revisionNumber);
		return this.d.reportDocumentService.request({ revision, schoolId, tenantSchema: TenantContext.getSchema(), userId: actor.userId });
	}
}

/* GET /report-cards/:id/document: not_requested | pending | ready | failed. Same visibility as the card. */
export class ReportDocumentStatusUseCase {
	constructor(private readonly d: Deps) {}
	async execute(id: string, access: Access, revisionNumber?: number) {
		const { revision } = await releasedFor(this.d, id, access, revisionNumber);
		return { state: (await this.d.reportDocumentService.stateOf(revision.id)).state };
	}
}

/* GET /report-cards/:id/document/download: the stored, hash-checked bytes. Authorised again on every call. */
export class DownloadReportDocumentUseCase {
	constructor(private readonly d: Deps) {}
	async execute(id: string, access: Access, revisionNumber?: number) {
		const { row, revision } = await releasedFor(this.d, id, access, revisionNumber);
		const found = await this.d.reportDocumentService.bytes(revision.id);
		if (!found) throw reportCardErrors.documentNotReady();
		return { buffer: found.bytes, filename: documentFilename(row, revision) };
	}
}
