import { getTenantClient } from "../../../infrastructure/database/prisma/prisma.client";
import { holdsReportSourceLock, lockReportSourcesExclusiveForCards } from "../../../infrastructure/database/report-source-lock";
import { CardRow } from "./card-table";

/*
| REPORT CARD REVISION DATA ACCESS. Every method uses getTenantClient(), so inside withTenantTransaction it joins the open
| transaction (the lifecycle services always run inside one). lockCards() is the single row-lock point of a card.
| lockSourcesForRelease() is the single exclusive source-lock point of a release (see infrastructure/database/report-source-lock.ts).
*/
export interface RevisionRow {
	id: string; reportCardId: string; revisionNumber: number; status: string; origin: string; basedOnRevisionId: string | null;
	snapshot: unknown; sourceFingerprint: string[]; teacherRemark: string | null; principalRemark: string | null;
	totalScore: number | null; averageScore: number | null; position: number | null; totalStudents: number | null;
	incompleteOverride: boolean; missingSubjects: unknown; amendmentReason: string | null; withdrawReason: string | null;
	releaseId: string | null; contentHash: string | null; createdById: string | null; createdAt: Date; releasedAt: Date | null; releasedById: string | null; supersededAt?: Date | null;
	templateVersionId?: string | null; brandingSnapshotId?: string | null;
	submittedById: string | null; submittedAt: Date | null; approvedById: string | null; approvedAt: Date | null;
}
export interface CardState extends CardRow { releasedRevisionId: string | null; openRevisionId: string | null; releasedRevision: RevisionRow | null; openRevision: RevisionRow | null }

export interface NewRevision {
	reportCardId: string; revisionNumber: number; origin: string; basedOnRevisionId: string | null; snapshot: unknown; sourceFingerprint: string[];
	teacherRemark: string | null; principalRemark: string | null; totalScore: number | null; averageScore: number | null; position: number | null; totalStudents: number | null;
	missingSubjects: unknown; amendmentReason?: string | null; createdById: string | null;
}
export interface NewAction { reportCardId: string; revisionId: string; action: string; step?: string | null; actorId: string | null; reason?: string | null; fromStatus?: string | null; toStatus?: string | null; contentHash?: string | null; releaseId?: string | null; refersToActionId?: string | null; createdAt: Date }

export class ReportCardRevisionsRepository {
	private get db() { return getTenantClient(); }
	private get revisions() { return this.db.reportCardRevision; }

	/**
	 * The FIRST statement of a release: the exclusive source lock of every class/term the requested cards belong to (sorted, one statement).
	 * Source writers hold the shared side of the same lock, so after this returns no source change is in flight and none can start until commit.
	 */
	async lockSourcesForRelease(cardIds: string[]): Promise<void> { await lockReportSourcesExclusiveForCards(this.db, cardIds); }
	/** True when this transaction holds the exclusive source lock of the class/term (checked in PostgreSQL, see holdsReportSourceLock). */
	holdsReleaseLock(classId: string, termId: string): Promise<boolean> { return holdsReportSourceLock(this.db, { classId, termId }, "exclusive"); }

	/** Locks the card rows (in id order, so two callers cannot deadlock) for the rest of the transaction. */
	async lockCards(ids: string[]): Promise<void> {
		if (ids.length === 0) return;
		await this.db.$queryRawUnsafe(`SELECT "id" FROM "ReportCard" WHERE "id" = ANY($1::text[]) ORDER BY "id" FOR UPDATE`, [...new Set(ids)].sort());
	}

	async cardStates(where: Record<string, unknown>): Promise<CardState[]> {
		const rows = await this.db.reportCard.findMany({ where: where as never, include: { releasedRevision: true, openRevision: true }, orderBy: { id: "asc" } });
		return rows as unknown as CardState[];
	}
	async cardState(id: string): Promise<CardState | null> { return (await this.cardStates({ id }))[0] ?? null; }
	slotOf(studentId: string, termId: string) { return this.db.reportCard.findUnique({ where: { studentId_termId: { studentId, termId } }, select: { id: true } }); }
	createSlot(data: { studentId: string; termId: string; classId: string }) { return this.db.reportCard.create({ data: { ...data, status: "draft" }, select: { id: true } }); }

	async byId(id: string): Promise<RevisionRow | null> { return (await this.revisions.findUnique({ where: { id } })) as unknown as RevisionRow | null; }
	async latestRevision(reportCardId: string): Promise<RevisionRow | null> {
		return (await this.revisions.findFirst({ where: { reportCardId }, orderBy: { revisionNumber: "desc" } })) as unknown as RevisionRow | null;
	}
	async createRevision(data: NewRevision): Promise<RevisionRow> {
		return (await this.revisions.create({ data: { ...data, snapshot: data.snapshot as never, missingSubjects: (data.missingSubjects ?? undefined) as never, status: "draft" } })) as unknown as RevisionRow;
	}
	/** Content or remark change of a DRAFT revision. The database refuses it for any other status. */
	async updateDraft(id: string, data: Record<string, unknown>): Promise<void> {
		await this.revisions.update({ where: { id }, data: data as never });
	}
	/** Moves one revision along an edge, only if it is still in the status the caller read (false = somebody else moved it). */
	async move(id: string, from: string, data: Record<string, unknown>): Promise<boolean> {
		return (await this.revisions.updateMany({ where: { id, status: from }, data: data as never })).count === 1;
	}
	async setPointers(cardId: string, pointers: { releasedRevisionId?: string | null; openRevisionId?: string | null }): Promise<void> {
		await this.db.reportCard.update({ where: { id: cardId }, data: pointers as never });
	}
	async updateLegacy(cardId: string, data: Record<string, unknown>): Promise<void> {
		await this.db.reportCard.update({ where: { id: cardId }, data: data as never });
	}
	/** The STAFF membership of this school for an account, or null (accounts are unique per persona in a school; the school is the tenant schema). */
	async staffMembershipOf(userId: string): Promise<{ id: string; status: string } | null> {
		return (await this.db.membership.findFirst({ where: { userId, persona: "STAFF" }, select: { id: true, status: true } })) as { id: string; status: string } | null;
	}
	/** Every action of one revision, oldest first (ties broken by id so the order is stable). */
	async actionsOf(revisionId: string): Promise<Array<{ id: string; action: string; actorId: string | null; refersToActionId: string | null; createdAt: Date }>> {
		return (await this.db.reportCardAction.findMany({ where: { revisionId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { id: true, action: true, actorId: true, refersToActionId: true, createdAt: true } })) as never;
	}
	/** Every clarification message on a card, across its revisions, oldest first. */
	async clarificationsOf(reportCardId: string): Promise<Array<{ id: string; revisionId: string; revisionNumber: number; authorId: string | null; message: string; createdAt: Date }>> {
		const rows = await this.db.reportCardAction.findMany({
			where: { reportCardId, action: "clarify" }, orderBy: [{ createdAt: "asc" }, { id: "asc" }],
			select: { id: true, revisionId: true, actorId: true, reason: true, createdAt: true, revision: { select: { revisionNumber: true } } },
		});
		return rows.map(r => ({ id: r.id, revisionId: r.revisionId, revisionNumber: r.revision.revisionNumber, authorId: r.actorId, message: r.reason ?? "", createdAt: r.createdAt }));
	}
	/** True when this account submitted any revision of the card. */
	async hasSubmitted(reportCardId: string, userId: string): Promise<boolean> {
		return (await this.revisions.count({ where: { reportCardId, submittedById: userId } })) > 0;
	}
	async appendAction(a: NewAction): Promise<string> {
		return (await this.db.reportCardAction.create({ data: { ...a, step: a.step ?? null, reason: a.reason ?? null, fromStatus: a.fromStatus ?? null, toStatus: a.toStatus ?? null, contentHash: a.contentHash ?? null, releaseId: a.releaseId ?? null, refersToActionId: a.refersToActionId ?? null }, select: { id: true } })).id;
	}
	async createRelease(data: { classId: string; termId: string; actorId: string | null; readiness: unknown; createdAt: Date }): Promise<string> {
		return (await this.db.reportRelease.create({ data: { classId: data.classId, termId: data.termId, mode: "manual", policy: "all_required", actorId: data.actorId, readiness: data.readiness as never, createdAt: data.createdAt }, select: { id: true } })).id;
	}
	/** The released revision of each card (families' view of "current"). */
	async releasedOf(cardIds: string[]): Promise<Map<string, RevisionRow>> {
		if (cardIds.length === 0) return new Map();
		const rows = (await this.revisions.findMany({ where: { reportCardId: { in: cardIds }, status: "released" } })) as unknown as RevisionRow[];
		return new Map(rows.map(r => [r.reportCardId, r]));
	}
	/** What families see now: the revision each card's releasedRevisionId points at, only if it really is that card's released revision. */
	async currentReleased(cardIds: string[]): Promise<Map<string, RevisionRow>> {
		const out = new Map<string, RevisionRow>();
		if (cardIds.length === 0) return out;
		const rows = await this.db.reportCard.findMany({ where: { id: { in: cardIds }, releasedRevisionId: { not: null } }, select: { id: true, releasedRevision: true } });
		for (const r of rows as unknown as Array<{ id: string; releasedRevision: RevisionRow | null }>) {
			if (r.releasedRevision && r.releasedRevision.reportCardId === r.id && r.releasedRevision.status === "released") out.set(r.id, r.releasedRevision);
		}
		return out;
	}
	/** Every revision of one card that has ever been released (released now, or superseded by a later release), oldest first. */
	async releasedHistory(cardId: string): Promise<RevisionRow[]> {
		return (await this.revisions.findMany({ where: { reportCardId: cardId, status: { in: ["released", "superseded"] }, releasedAt: { not: null } }, orderBy: { revisionNumber: "asc" } })) as unknown as RevisionRow[];
	}
	/** One released or superseded revision of a card by number (never a draft, withdrawn or discarded one). */
	async releasedRevisionNumbered(cardId: string, revisionNumber: number): Promise<RevisionRow | null> {
		return (await this.revisions.findFirst({ where: { reportCardId: cardId, revisionNumber, status: { in: ["released", "superseded"] }, releasedAt: { not: null } } })) as unknown as RevisionRow | null;
	}
	async reopenPolicy(): Promise<string | null> {
		return (await this.db.schoolSettings.findFirst({ select: { reportReopenPolicy: true } }))?.reportReopenPolicy ?? null;
	}
}
