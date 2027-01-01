import type { Access } from "../../../foundation/access.service";
import { AuditService } from "../../audit/services/audit.service";
import type { ReportCardsRepository } from "../repositories/report-cards.repository";
import { CARD_INCLUDE } from "../repositories/card-table";
import type { ReportCardNotifier, PublishedCardRef } from "../services/report-card-notifier.service";
import type { ReportCardReleaseService, CardOutcome } from "../services/report-card-release.service";
import type { ReportCardLifecycleService } from "../services/report-card-lifecycle.service";
import { reportCardErrors } from "../domain/report-cards.errors";
import { isVisibleCard } from "../domain/report-card.policy";
import { AppError } from "../../../shared/errors/domain.errors";
import { PublishDtoType, UnpublishDtoType } from "../dtos/report-card.dto";

interface Dependencies {
    reportCardsRepository: ReportCardsRepository; reportCardReleaseService: ReportCardReleaseService; reportCardLifecycleService: ReportCardLifecycleService;
    reportCardNotifier: ReportCardNotifier; auditService: AuditService;
}
export type { CardOutcome };

/*
| PUBLISH report cards (report_cards.publish). Only an approved revision is released: see ReportCardReleaseService.
|  - a class/term goes out as a whole (all-required): if one student's card is missing or not ready, none of that class/term is published
|  - only an APPROVED revision with an effective approval (not invalidated by a later return) and sources that are still fresh can be released; a draft, submitted, under review or returned card is refused as not_approved, and a card whose sources changed since approval must be returned for correction and approved again
|  - a card with no scored subject cannot be published; with subjects still unpublished it needs allowMissing AND report_cards.publish_incomplete (audited with the missing subjects)
|  - releasing keeps the approved revision's content frozen (it never changes again), shows it to the student and guardians, and tells the guardians
|  - the answer lists each card
*/
export class PublishReportCardsUseCase {
    constructor(private readonly d: Dependencies) {}

    async execute(dto: PublishDtoType, schoolId: string, access: Access, actor: { userId: string }, now: Date = new Date()) {
        const repo = this.d.reportCardsRepository;
        const ids = [...new Set(dto.ids)];
        const r = await this.d.reportCardReleaseService.release({ ids, allowMissing: !!dto.allowMissing, access, actor, now, schoolId });
        const out: PublishedCardRef[] = r.released.map(c => ({ id: c.id, studentId: c.studentId, publishedAt: now, snapshot: c.snapshot }));

        // Tell the guardians. Publishing has already happened and stays, whatever this does.
        let told = 0, notifyError: string | null = null;
        try {
            const n = await this.d.reportCardNotifier.notifyPublished(schoolId, actor.userId, out);
            told = n.told.length;
            if (n.told.length) await repo.cards.updateMany({ where: { id: { in: n.told }, status: "published" }, data: { status: "sent" } });
        } catch (e) { notifyError = e instanceof Error ? e.message : "could not tell guardians"; console.error("report cards: could not tell guardians:", notifyError); }

        await this.d.auditService.log({
            userId: actor.userId, schoolId, action: "report_cards.published", entity: "ReportCard", module: "report_cards",
            newValue: { published: out.length, requested: ids.length, ids: out.slice(0, 100).map(c => c.id), allowMissing: !!dto.allowMissing, incompleteOverride: r.overridden.length > 0, overridden: r.overridden.slice(0, 100), guardiansTold: told, notifyError, positionRevisions: r.positionRevisions },
        });
        return { published: out.length, guardiansTold: told, notifyError, results: r.outcomes };
    }
}

/*
| TAKE REPORT CARDS BACK (report_cards.publish). Needs a reason. The released revision is WITHDRAWN (kept in the history, with the reason, which stays internal),
| the card disappears from students and guardians at once, and a new draft revision is opened so the remarks can be edited again.
| Publishing it later is a new release (guardians are told again).
*/
export class UnpublishReportCardsUseCase {
    constructor(private readonly d: Dependencies) {}

    async execute(dto: UnpublishDtoType, schoolId: string, access: Access, actor: { userId: string }, now: Date = new Date()) {
        if (!access.can("report_cards.publish")) throw reportCardErrors.notAllowed("take report cards back");
        const repo = this.d.reportCardsRepository;
        const ids = [...new Set(dto.ids)];
        const rows = await repo.cards.findMany({ where: { id: { in: ids } }, include: CARD_INCLUDE });
        const by = new Map(rows.map(r => [r.id, r]));
        const results: CardOutcome[] = []; const done: string[] = [];
        for (const id of ids) {
            const row = by.get(id);
            if (!row) { results.push({ id, ok: false, reason: "not_found" }); continue; }
            try {
                await this.d.reportCardLifecycleService.withdraw({ cardId: id, reason: dto.reason, actor, now, trigger: "unpublish" });
                results.push({ id, ok: true }); done.push(id);
            } catch (e) {
                if (e instanceof AppError && e.code === "REPORT_CARD_NOT_RELEASED") results.push({ id, ok: false, reason: isVisibleCard(row.status) ? "not_backfilled" : "not_published" });
                else throw e;
            }
        }
        await this.d.auditService.log({
            userId: actor.userId, schoolId, action: "report_cards.unpublished", entity: "ReportCard", module: "report_cards",
            newValue: { unpublished: done.length, requested: ids.length, ids: done.slice(0, 100), reason: dto.reason },
        });
        return { unpublished: done.length, results };
    }
}

/*
| AMEND a released report card (report_cards.publish, with a reason that stays internal). Opens a NEW draft revision based on the released one;
| the released revision keeps being what families see until the amendment is released.
*/
export class AmendReportCardUseCase {
    constructor(private readonly d: Dependencies) {}

    async execute(id: string, reason: string, access: Access, actor: { userId: string }, now: Date = new Date()) {
        if (!access.can("report_cards.publish")) throw reportCardErrors.notAllowed("amend report cards");
        return this.d.reportCardLifecycleService.amend({ cardId: id, reason, actor, now });
    }
}
