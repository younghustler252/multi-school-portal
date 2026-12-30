import type { Access } from "../../../foundation/access.service";
import { TenantContext } from "../../../infrastructure/database/prisma/tenant.context";
import type { ReportCardsRepository } from "../repositories/report-cards.repository";
import type { ReportCardRevisionsRepository, RevisionRow } from "../repositories/report-card-revisions.repository";
import { CARD_INCLUDE, snapshotOf } from "../repositories/card-table";
import { cardsViewWhere } from "../services/report-card-scope";
import { reportCardErrors } from "../domain/report-cards.errors";
import type { ReportDocumentService } from "../services/report-document.service";

interface Deps { reportCardsRepository: ReportCardsRepository; reportCardRevisionsRepository: ReportCardRevisionsRepository; reportDocumentService: ReportDocumentService }

/** The card the caller may see, and its CURRENT released revision. Anything else is the usual indistinguishable not-found. */
export async function releasedFor(d: Pick<Deps, "reportCardsRepository" | "reportCardRevisionsRepository">, id: string, access: Access) {
	const row = await d.reportCardsRepository.cards.findFirst({ where: { AND: [{ id }, cardsViewWhere(access)] }, include: CARD_INCLUDE });
	if (!row) throw reportCardErrors.notFound();
	const revision = (await d.reportCardRevisionsRepository.currentReleased([row.id])).get(row.id);
	if (!revision) throw reportCardErrors.notFound();
	return { row, revision };
}

export const documentFilename = (row: { student: { firstName: string; lastName: string } }, revision: RevisionRow): string => {
	const snap = snapshotOf(revision);
	const safe = `${row.student.firstName}-${row.student.lastName}-${snap?.term ?? "term"}`.replace(/[^A-Za-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
	return `${safe || "report-card"}.pdf`;
};

/* POST /report-cards/:id/document (plan feature report_cards.pdf on the route): asks for the issued PDF of the CURRENT released revision. 200 ready, 202 pending. */
export class RequestReportDocumentUseCase {
	constructor(private readonly d: Deps) {}
	async execute(id: string, schoolId: string, access: Access, actor: { userId: string | null }) {
		const { revision } = await releasedFor(this.d, id, access);
		return this.d.reportDocumentService.request({ revision, schoolId, tenantSchema: TenantContext.getSchema(), userId: actor.userId });
	}
}

/* GET /report-cards/:id/document: not_requested | pending | ready | failed. Same visibility as the card. */
export class ReportDocumentStatusUseCase {
	constructor(private readonly d: Deps) {}
	async execute(id: string, access: Access) {
		const { revision } = await releasedFor(this.d, id, access);
		return { state: (await this.d.reportDocumentService.stateOf(revision.id)).state };
	}
}

/* GET /report-cards/:id/document/download: the stored, hash-checked bytes. Authorised again on every call. */
export class DownloadReportDocumentUseCase {
	constructor(private readonly d: Deps) {}
	async execute(id: string, access: Access) {
		const { row, revision } = await releasedFor(this.d, id, access);
		const found = await this.d.reportDocumentService.bytes(revision.id);
		if (!found) throw reportCardErrors.documentNotReady();
		return { buffer: found.bytes, filename: documentFilename(row, revision) };
	}
}
