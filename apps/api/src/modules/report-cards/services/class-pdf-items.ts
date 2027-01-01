import type { ReportCardsRepository } from "../repositories/report-cards.repository";
import { snapshotOf } from "../repositories/card-table";
import { CardSnapshot, isVisibleCard } from "../domain/report-card.policy";
import { reportCardErrors } from "../domain/report-cards.errors";
import type { ReportCardRevisionsRepository } from "../repositories/report-card-revisions.repository";
import type { ReportSnapshotsRepository } from "../repositories/report-snapshots.repository";
import { frozenPresentation, type FrozenPresentation } from "./report-card-renderer.service";

export interface ClassPdfClass { id: string; name: string; classTeacherId: string | null }
export interface ClassPdfItem { snap: CardSnapshot; remarks: { teacherRemark: string | null; principalRemark: string | null }; draft: boolean; frozen?: FrozenPresentation | null }
export interface ClassPdfSources { revisions?: ReportCardRevisionsRepository; snapshots?: ReportSnapshotsRepository }

/**
 * Every card of a class that has content to print, for a whole-class PDF. Shared by the use case (which checks
 * access first) and the background worker (trusted system context, no access check). Throws classNotFound /
 * nothingPublished — never returns an empty, useless result.
 */
export async function loadClassPdfItems(
    repo: ReportCardsRepository, termId: string, classId: string, include: "published" | "all", src: ClassPdfSources = {},
): Promise<{ cls: ClassPdfClass; items: ClassPdfItem[] }> {
    const cls = await repo.classOf(classId);
    if (!cls) throw reportCardErrors.classNotFound();

    const list = await repo.studentsOnList(classId, termId);
    const cards = await repo.cardsOfStudents(termId, list.map(e => e.studentId));
    const released = src.revisions ? await src.revisions.currentReleased(cards.map(c => c.id)) : new Map();
    const looks = new Map<string, FrozenPresentation | null>();
    const lookOf = async (rev: { templateVersionId?: string | null; brandingSnapshotId?: string | null }) => {
        if (!rev.templateVersionId || !rev.brandingSnapshotId || !src.snapshots) return null;
        const key = `${rev.templateVersionId}:${rev.brandingSnapshotId}`;
        if (!looks.has(key)) { const f = await src.snapshots.loadFrozen(rev.templateVersionId, rev.brandingSnapshotId); looks.set(key, f ? frozenPresentation(f.template, f.branding) : null); }
        return looks.get(key)!;
    };
    const sorted = [...cards].sort((a, b) => `${a.student.lastName}${a.student.firstName}`.localeCompare(`${b.student.lastName}${b.student.firstName}`));
    const items: ClassPdfItem[] = [];
    for (const c of sorted) {
        const rev = released.get(c.id);
        if (rev) {
            const snap = snapshotOf(rev);
            if (snap) items.push({ snap, remarks: { teacherRemark: rev.teacherRemark, principalRemark: rev.principalRemark }, draft: false, frozen: await lookOf(rev) });
            continue;
        }
        const own = snapshotOf(c);
        if (!own || (include !== "all" && !isVisibleCard(c.status))) continue;
        items.push({ snap: own, remarks: { teacherRemark: c.teacherRemark, principalRemark: c.principalRemark }, draft: !isVisibleCard(c.status), frozen: null });
    }
    if (items.length === 0) throw reportCardErrors.nothingPublished();
    return { cls, items };
}
