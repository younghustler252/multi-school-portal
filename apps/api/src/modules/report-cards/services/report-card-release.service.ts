import type { Access } from "../../../foundation/access.service";
import { withTenantTransaction } from "../../../infrastructure/database/prisma/prisma.client";
import type { ReportCardsRepository } from "../repositories/report-cards.repository";
import type { CardState, ReportCardRevisionsRepository } from "../repositories/report-card-revisions.repository";
import type { ReportCardBuilder } from "./report-card-builder.service";
import type { ReportCardLifecycleService, Actor, TxRunner } from "./report-card-lifecycle.service";
import { CardSnapshot, isLegacyFingerprint, isVisibleCard, publishBlockers, staleness } from "../domain/report-card.policy";
import { reportCardErrors } from "../domain/report-cards.errors";
import { snapshotOf } from "../repositories/card-table";

interface Dependencies {
	reportCardsRepository: ReportCardsRepository; reportCardRevisionsRepository: ReportCardRevisionsRepository;
	reportCardBuilder: ReportCardBuilder; reportCardLifecycleService: ReportCardLifecycleService;
}

export interface CardOutcome { id: string; ok: boolean; reason?: string; detail?: string[] }
export interface ReleasedRef { id: string; studentId: string; snapshot: CardSnapshot }
export interface ReleaseResult { outcomes: CardOutcome[]; released: ReleasedRef[]; overridden: Array<{ id: string; missing: string[] }>; positionRevisions: number }

/*
| THE RELEASE SERVICE: the one way a report card revision becomes visible to families (the publish route and any internal caller use it).
| TEMPORARY COMPATIBILITY (pending the R2.3 Report Desk): an authorised publisher releases a ready draft directly. The real publisher and
| time are recorded; no submit, review or approval is invented.
|
| ALL-REQUIRED PER CLASS AND TERM (PD-3). A class/term is released as a whole or not at all. The required set is every student on the
| class list: each must have a report card that is either (a) in this request and ready, or (b) already released with nothing pending.
| If one is missing or not ready, nothing of that class/term is released and every requested card is told why. The existing per-card
| override stays: a card with unpublished subjects is ready only with allowMissing AND report_cards.publish_incomplete.
| Everything that is released is released in ONE transaction (release record, revisions, pointers, actions, audit events).
|
| SOURCE LOCK (REM-010). The FIRST database statement of the transaction takes the exclusive source lock of every class/term of the requested
| cards (infrastructure/database/report-source-lock.ts). Source writers (mark sheet moves, class subjects, enrolments) hold the shared side, so
| every readiness check, fingerprint read and card write below sees a source set no writer can change until this transaction ends.
*/
export class ReportCardReleaseService {
	constructor(private readonly d: Dependencies, private readonly tx: TxRunner = withTenantTransaction) {}

	async release(input: { ids: string[]; allowMissing: boolean; access: Access; actor: Actor; now: Date }): Promise<ReleaseResult> {
		const { access } = input;
		if (!access.can("report_cards.publish")) throw reportCardErrors.notAllowed("publish report cards");
		if (input.allowMissing && !access.can("report_cards.publish_incomplete")) throw reportCardErrors.notAllowed("publish report cards with unpublished subjects");

		return this.tx(async () => {
			const revs = this.d.reportCardRevisionsRepository, repo = this.d.reportCardsRepository;
			const ids = [...new Set(input.ids)];
			await revs.lockSourcesForRelease(ids);   // first statement: nothing is read before the sources are locked
			const rows = await revs.cardStates({ id: { in: ids } });
			const by = new Map(rows.map(r => [r.id, r]));
			const outcome = new Map<string, CardOutcome>();
			const prints = new Map<string, string[]>();
			const groups = new Map<string, { classId: string; termId: string; ids: string[] }>();

			// A card may have changed class between the lock statement and this read (generating moves a slot's class): never release it unlocked.
			for (const key of new Set(rows.filter(r => r.classId).map(r => `${r.classId}:${r.termId}`))) {
				const [classId, termId] = key.split(":");
				if (!(await revs.holdsReleaseLock(classId, termId))) throw reportCardErrors.sourceLockMissing(classId, termId);
			}

			for (const id of ids) {
				const row = by.get(id);
				if (!row) { outcome.set(id, { id, ok: false, reason: "not_found" }); continue; }
				const own = await this.ownReason(row, input.allowMissing, prints);
				if (own) { outcome.set(id, { id, ok: false, ...own }); if (own.reason === "already_published") continue; }
				if (!row.classId) continue;
				const key = `${row.classId}:${row.termId}`;
				const g = groups.get(key) ?? { classId: row.classId, termId: row.termId, ids: [] };
				g.ids.push(id); groups.set(key, g);
			}

			const released: ReleasedRef[] = []; const overridden: Array<{ id: string; missing: string[] }> = [];
			let positionRevisions = 0;

			for (const g of groups.values()) {
				const asked = g.ids.filter(id => by.get(id)!.openRevision && !outcome.get(id)?.reason?.match(/^(not_found|already_published)$/));
				const ownBlocked = asked.filter(id => outcome.has(id));
				const enrolled = await repo.studentsOnList(g.classId, g.termId);
				const classCards = await revs.cardStates({ termId: g.termId, studentId: { in: enrolled.map(e => e.studentId) } });
				const cardOf = new Map(classCards.map(c => [c.studentId, c]));
				const blockers: string[] = [];
				for (const e of enrolled) {
					const name = `${e.student.firstName} ${e.student.lastName}`.trim();
					const c = cardOf.get(e.studentId);
					if (c && asked.includes(c.id)) continue;
					if (!c) blockers.push(`${name}: no report card yet`);
					else if (c.releasedRevision && !c.openRevision) continue;
					else if (c.openRevision) blockers.push(`${name}: has a report card that is not part of this release`);
					else blockers.push(`${name}: report card is not released`);
				}
				for (const id of ownBlocked) blockers.push(`${by.get(id)!.studentId}: ${outcome.get(id)!.reason}`);

				if (blockers.length || asked.length === 0) {
					if (blockers.length) for (const id of asked.filter(i => !outcome.has(i))) outcome.set(id, { id, ok: false, reason: "class_not_ready", detail: ["A class is released as a whole. Not ready: " + blockers.slice(0, 20).join("; ")] });
					continue;
				}

				const items = asked.map(id => {
					const snap = snapshotOf({ snapshot: by.get(id)!.openRevision!.snapshot })!;
					return { cardId: id, snap, missing: snap.result.missing.map(m => m.subjectName) };
				});
				const done = await this.d.reportCardLifecycleService.releaseDrafts({
					classId: g.classId, termId: g.termId, actor: input.actor, now: input.now,
					items: items.map(i => ({ cardId: i.cardId, missingOverride: i.missing.length ? i.missing : null })),
					readiness: { required: enrolled.length, requested: asked.length, alreadyReleased: enrolled.length - asked.length, incompleteOverride: items.filter(i => i.missing.length).map(i => i.cardId) },
				});
				for (const r of done.released) {
					const it = items.find(i => i.cardId === r.cardId)!;
					released.push({ id: r.cardId, studentId: by.get(r.cardId)!.studentId, snapshot: it.snap });
					outcome.set(r.cardId, { id: r.cardId, ok: true });
					if (it.missing.length) overridden.push({ id: r.cardId, missing: it.missing });
				}

				const rankingChanged = done.released.some(r => r.origin === "amendment" && r.previous && r.previous.averageScore !== r.released.averageScore);
				if (rankingChanged) {
					const ctx = await this.d.reportCardBuilder.loadClass(g.classId, g.termId);
					if (ctx) {
						const positions = new Map([...ctx.results].map(([sid, r]) => [sid, { position: r.position, outOf: r.outOf }]));
						const recalculated = await this.d.reportCardLifecycleService.createPositionDrafts({ classId: g.classId, termId: g.termId, positions, excludeCardIds: done.released.map(r => r.cardId), actor: input.actor, now: input.now });
						if (recalculated.blocked.length) throw reportCardErrors.positionReconciliationBlocked(recalculated.blocked);
						positionRevisions += recalculated.created.length + recalculated.updated.length;
					}
				}
			}
			return { outcomes: ids.map(id => outcome.get(id) ?? { id, ok: false, reason: "not_ready" }), released, overridden, positionRevisions };
		});
	}

	/** Why ONE card cannot go out on its own account (null = fine). */
	private async ownReason(row: CardState, allowMissing: boolean, prints: Map<string, string[]>): Promise<{ reason: string; detail?: string[] } | null> {
		const open = row.openRevision;
		if (!open) {
			if (row.releasedRevision) return { reason: "already_published" };
			return { reason: isVisibleCard(row.status) ? "not_backfilled" : "not_generated" };
		}
		if (open.status !== "draft") return { reason: "revision_locked", detail: [`This report card is ${open.status}`] };
		const snap = snapshotOf({ snapshot: open.snapshot });
		if (!snap || !row.classId) return { reason: "not_generated" };
		const key = `${row.classId}:${row.termId}`;
		if (!prints.has(key)) prints.set(key, await this.d.reportCardBuilder.currentFingerprint(row.classId, row.termId));
		if (isLegacyFingerprint(snap.fingerprint)) return { reason: "stale", detail: ["This card was made before class lists and subject sets were tracked. Generate it again"] };
		const st = staleness(snap, prints.get(key)!);
		if (st.stale) return { reason: "stale", detail: [st.reason ?? "The mark sheets changed. Generate this card again"] };
		const blockers = publishBlockers(snap, allowMissing);
		if (blockers.length) return { reason: "blocked", detail: blockers };
		return null;
	}
}
