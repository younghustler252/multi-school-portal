import { ReportCardBuilder } from "../../src/modules/report-cards/services/report-card-builder.service";
import { CardRow, CardWithRefs, CardTable } from "../../src/modules/report-cards/repositories/card-table";

/* In-memory stand-ins: a repository, a card table that understands the simple filters the use cases send, an access object, an audit log. */
export const parts = [{ position: 1, name: "CA", kind: "ca", maxScore: 40 }, { position: 2, name: "Exam", kind: "exam", maxScore: 60 }];
export const scale = [{ minScore: 0, grade: "F", remark: "Fail", isPass: false }, { minScore: 40, grade: "C", remark: "Credit", isPass: true }, { minScore: 70, grade: "A", remark: "Excellent", isPass: true }];
export const BANDS = scale;

export function access(over: { can?: string[]; scopes?: Record<string, string>; persona?: string; me?: string | null; branches?: string[]; grantsAll?: boolean } = {}) {
    const listed = new Set(over.can ?? []);
    const can = over.grantsAll ? { has: (_: string) => true } : listed;
    return {
        persona: over.persona ?? "STAFF", personaEntityId: over.me === undefined ? "t1" : over.me,
        explicitScopeOf: (k: string) => listed.has(k) ? (over.scopes?.[k] ?? "ALL") : null,
        can: (k: string) => can.has(k), scopeOf: (k: string) => can.has(k) ? (over.scopes?.[k] ?? "ALL") : null,
        branchScope: (k: string) => !can.has(k) ? null : (over.scopes?.[k] ?? "ALL") === "ALL" ? "ALL" : (over.branches ?? []),
        canActInBranch: (k: string, b: string) => can.has(k) && ((over.scopes?.[k] ?? "ALL") === "ALL" || (over.branches ?? []).includes(b)),
    } as any;
}
export const admin = () => access({ can: ["report_cards.view", "report_cards.generate", "report_cards.principal_remark", "report_cards.publish", "report_cards.publish_incomplete"] });
/** What a release now needs: each card submitted by `submitter`, claimed and approved by `reviewer` (an explicit ALL-scope review grant). Uses the real lifecycle methods, nothing is written around them. */
export const REVIEWER_ID = "reviewer-1", PREPARER_ID = "preparer-1";
export const reviewerAccess = (userId = REVIEWER_ID) => Object.assign(access({ me: userId, can: ["report_cards.view", "report_cards.review"] }), { userId });
export async function approveCards(lifecycle: { submit: Function; claim: Function; approve: Function }, ids: string[], o: { submitter?: string; reviewer?: string; now?: Date } = {}) {
    const now = o.now ?? new Date("2026-10-05T09:00:00Z"), submitter = { userId: o.submitter ?? PREPARER_ID }, reviewer = { userId: o.reviewer ?? REVIEWER_ID }, acc = reviewerAccess(reviewer.userId);
    for (const id of ids) {
        await lifecycle.submit({ cardId: id, actor: submitter, now });
        await lifecycle.claim({ cardId: id, actor: reviewer, access: acc, now });
        await lifecycle.approve({ cardId: id, actor: reviewer, access: acc, now });
    }
}
export const classTeacher = (me = "t1") => access({ me, can: ["report_cards.view", "report_cards.generate"], scopes: { "report_cards.view": "ASSIGNED", "report_cards.generate": "ASSIGNED" } });

function matches(row: any, where: any): boolean {
    if (!where) return true;
    return Object.entries(where).every(([k, v]: [string, any]) => {
        if (k === "AND") return (v as any[]).every(w => matches(row, w));
        if (k === "id" || k === "studentId" || k === "termId" || k === "classId" || k === "status") {
            if (v && typeof v === "object" && "in" in v) return v.in.includes(row[k]);
            return row[k] === v;
        }
        return true;   // relation filters (who may see it) are tested on their own
    });
}

export function fakeCards(initial: Array<Partial<CardRow> & { id: string; studentId: string; termId: string }>, names: Record<string, [string, string]> = {}) {
    let n = 100;
    const rows: CardWithRefs[] = initial.map(r => full(r, names));
    function full(r: any, nm: Record<string, [string, string]>): CardWithRefs {
        const [fn, ln] = nm[r.studentId] ?? [r.studentId, "X"];
        return {
            classId: "c1", status: "draft", teacherRemark: null, principalRemark: null, totalScore: null, averageScore: null, position: null, totalStudents: null, snapshot: null, pdfUrl: null, releasedRevisionId: null, openRevisionId: null,
            generatedAt: null, generatedById: null, publishedAt: null, publishedById: null, unpublishReason: null, emailSentAt: null, smsSentAt: null, createdAt: new Date(), updatedAt: new Date(),
            ...r, student: { id: r.studentId, firstName: fn, lastName: ln, admissionNumber: null }, class: { id: "c1", name: "JSS 1", classTeacherId: "t1" },
            term: { id: r.termId, name: "FIRST", session: { id: "s1", name: "2026/2027" } },
        } as CardWithRefs;
    }
    const table = {
        findMany: async a => rows.filter(r => matches(r, (a as any).where)),
        findFirst: async a => rows.find(r => matches(r, (a as any).where)) ?? null,
        count: async a => rows.filter(r => matches(r, (a as any).where)).length,
        create: async (a: any) => { const r = full({ id: `new${n++}`, ...a.data }, names); rows.push(r); return r; },
        update: async (a: any) => { const r = rows.find(x => x.id === a.where.id)!; Object.assign(r, a.data); return r; },
        updateMany: async (a: any) => { const hit = rows.filter(r => matches(r, a.where)); hit.forEach(r => Object.assign(r, a.data)); return { count: hit.length }; },
    } as unknown as CardTable;   // an in-memory stand-in for the generated delegate: only the calls the services make
    return { rows, table };
}

export interface World {
    students: Array<{ id: string; firstName: string; lastName: string; admissionNumber: string | null; gender: string | null }>;
    subjects: Array<{ id: string; name: string; sheet: null | { id: string; status: string; publishedAt: Date; scale?: any } }>;
    scores: Record<string, Record<string, [number, number]>>;   // sheetId -> studentId -> [ca, exam]
    classTeacherId?: string | null;
}
export function fakeRepo(world: World, cardsInit: any[] = []) {
    const { rows, table } = fakeCards(cardsInit, Object.fromEntries(world.students.map(s => [s.id, [s.firstName, s.lastName] as [string, string]])));
    const repo: any = {
        cards: table,
        inTransaction: async (fn: any) => fn(table),
        currentTerm: async () => ({ id: "term1" }),
        term: async (id: string) => id ? ({ id, name: "FIRST", session: { id: "s1", name: "2026/2027" } }) : null,
        classOf: async (id: string) => id === "c1" ? ({ id: "c1", name: "JSS 1", level: "jss", branchId: "b1", classTeacherId: world.classTeacherId === undefined ? "t1" : world.classTeacherId }) : null,
        studentsOnList: async () => world.students.map(s => ({ studentId: s.id, student: s })),
        subjectsWithSheets: async () => world.subjects.map(s => ({
            id: s.id, subject: { name: s.name }, staff: { firstName: "Mr", lastName: "T" },
            sheet: s.sheet ? { id: s.sheet.id, status: s.sheet.status, components: parts, scale: s.sheet.scale ?? scale, publishedAt: s.sheet.publishedAt } : null,
        })),
        gradesForSheets: async (ids: string[]) => ids.flatMap(sid => Object.entries(world.scores[sid] ?? {}).map(([studentId, [ca, ex]], i) => {
            const total = ca + ex;
            return { sheetId: sid, studentId, total, grade: total >= 70 ? "A" : total >= 40 ? "C" : "F", remark: "r", position: i + 1, totalStudents: Object.keys(world.scores[sid]).length,
                scores: [{ position: 1, score: ca, isAbsent: false }, { position: 2, score: ex, isAbsent: false }] };
        })),
        attendanceByStudent: async () => new Map([["a", [{ status: "present" }, { status: "present" }, { status: "absent" }]]]),
        guardiansOf: async (ids: string[]) => new Map(ids.map(id => [id, [{ id: `g-${id}`, firstName: "Mrs", email: `${id}@x.test`, phone: null, userId: `u-${id}` }]])),
        cardsOfStudents: async (termId: string, ids: string[]) => rows.filter(r => r.termId === termId && ids.includes(r.studentId)),
    };
    const grades: any = { bandsFor: async () => BANDS };
    const builder = new ReportCardBuilder({ reportCardsRepository: repo, gradesSheetsRepository: grades });
    return { repo, rows, builder };
}

export const STUDENTS = ["a", "b", "c"].map(id => ({ id, firstName: id.toUpperCase(), lastName: "Pupil", admissionNumber: null, gender: null }));
export const pub = (id: string, status = "published", at = "2026-10-01T10:00:00Z") => ({ id, status, publishedAt: new Date(at) });
export function worldWith(subjects: Array<{ id: string; name: string; sheet: any }>, scores: World["scores"], extra: Partial<World> = {}): World {
    return { students: STUDENTS, subjects, scores, ...extra };
}
export const auditLog = () => { const entries: any[] = []; return { entries, svc: { log: async (e: any) => { entries.push(e); } } as any }; };

/* ── in-memory revisions store: the same repository interface the lifecycle services use, over the fake card rows ── */
import { ReportCardLifecycleService } from "../../src/modules/report-cards/services/report-card-lifecycle.service";
import { ReportCardReleaseService } from "../../src/modules/report-cards/services/report-card-release.service";

export function fakeRevisions(rows: any[], table: any, opts: { policy?: { value: string | null } } = {}) {
	const revs: any[] = [], actions: any[] = [], releases: any[] = []; let n = 0;
	const byId = (id: string | null) => (id ? revs.find(r => r.id === id) ?? null : null);
	const state = (c: any) => ({ releasedRevisionId: null, openRevisionId: null, ...c, releasedRevision: byId(c.releasedRevisionId ?? null), openRevision: byId(c.openRevisionId ?? null) });
	const test = (v: any, x: any): boolean => v && typeof v === "object" && !Array.isArray(v)
		? ("in" in v ? v.in.includes(x) : "notIn" in v ? !v.notIn.includes(x) : "not" in v ? x !== v.not : true) : x === v;
	const match = (row: any, where: any) => Object.entries(where ?? {}).every(([k, v]) => test(v, row[k] ?? null));
	const repo: any = {
		lockCards: async () => {},
		lockSourcesForRelease: async () => {},
		holdsReleaseLock: async () => true,
		cardStates: async (w: any) => rows.filter(r => match(r, w)).map(state),
		cardState: async (id: string) => { const r = rows.find(x => x.id === id); return r ? state(r) : null; },
		slotOf: async (studentId: string, termId: string) => { const r = rows.find(x => x.studentId === studentId && x.termId === termId); return r ? { id: r.id } : null; },
		createSlot: async (d: any) => { const r = await table.create({ data: { ...d, status: "draft" } }); return { id: r.id }; },
		latestRevision: async (id: string) => revs.filter(r => r.reportCardId === id).sort((a, b) => b.revisionNumber - a.revisionNumber)[0] ?? null,
		createRevision: async (d: any) => { const r = { id: `rev${++n}`, status: "draft", incompleteOverride: false, withdrawReason: null, releaseId: null, contentHash: null, releasedAt: null, releasedById: null, createdAt: new Date(), amendmentReason: null, ...d }; revs.push(r); return r; },
		updateDraft: async (id: string, data: any) => { Object.assign(byId(id), data); },
		move: async (id: string, from: string, data: any) => { const r = byId(id); if (!r || r.status !== from) return false; Object.assign(r, data); return true; },
		setPointers: async (cid: string, p: any) => { Object.assign(rows.find(r => r.id === cid), p); },
		updateLegacy: async (cid: string, data: any) => { Object.assign(rows.find(r => r.id === cid), data); },
		appendAction: async (a: any) => { const id = `act${actions.length + 1}`; actions.push({ ...a, id }); return id; },
		actionsOf: async (revisionId: string) => actions.filter((x: any) => x.revisionId === revisionId).map((x: any) => ({ id: x.id, action: x.action, actorId: x.actorId ?? null, refersToActionId: x.refersToActionId ?? null, createdAt: x.createdAt })),
		hasSubmitted: async (cardId: string, userId: string) => revs.some(r => r.reportCardId === cardId && r.submittedById === userId),
		createRelease: async (d: any) => { releases.push(d); return `rel${releases.length}`; },
		releasedOf: async (ids: string[]) => new Map(revs.filter(r => r.status === "released" && ids.includes(r.reportCardId)).map(r => [r.reportCardId, r])),
		currentReleased: async (ids: string[]) => new Map(rows.filter(c => ids.includes(c.id) && c.releasedRevisionId).map(c => [c.id, byId(c.releasedRevisionId)] as const).filter(([id, r]) => r && r.reportCardId === id && r.status === "released") as any),
		releasedHistory: async (id: string) => revs.filter(r => r.reportCardId === id && ["released", "superseded"].includes(r.status) && r.releasedAt).sort((a, b) => a.revisionNumber - b.revisionNumber),
		reopenPolicy: async () => opts.policy?.value ?? null,
	};
	return { repo, revs, actions, releases };
}

export function lifecycleOf(world: ReturnType<typeof fakeRepo>, audit: any, opts: { policy?: { value: string | null } } = {}) {
	const store = fakeRevisions(world.rows, world.repo.cards, opts);
	const tx = <T>(w: () => Promise<T>) => w();
	const lifecycle = new ReportCardLifecycleService({ reportCardRevisionsRepository: store.repo, reportCardsRepository: world.repo, auditService: audit }, tx);
	const release = new ReportCardReleaseService({ reportCardsRepository: world.repo, reportCardRevisionsRepository: store.repo, reportCardBuilder: world.builder, reportCardLifecycleService: lifecycle }, tx);
	return { ...store, lifecycle, release };
}

/** A card that is already released with its revision (what the backfill leaves for a published card). */
export function seedReleased(store: ReturnType<typeof fakeRevisions>, rows: any[], cardId: string, over: Record<string, unknown> = {}) {
	const card = rows.find(r => r.id === cardId);
	const rev = { id: `rev-seed-${cardId}`, reportCardId: cardId, revisionNumber: 1, status: "released", origin: "backfill", basedOnRevisionId: null, snapshot: card.snapshot, sourceFingerprint: card.snapshot?.fingerprint ?? [],
		teacherRemark: card.teacherRemark, principalRemark: card.principalRemark, totalScore: card.totalScore, averageScore: card.averageScore, position: card.position, totalStudents: card.totalStudents,
		incompleteOverride: false, missingSubjects: null, amendmentReason: null, withdrawReason: null, releaseId: null, contentHash: null, createdById: null, createdAt: new Date(), releasedAt: card.publishedAt ?? null, releasedById: card.publishedById ?? null, ...over };
	store.revs.push(rev); card.releasedRevisionId = rev.id; return rev;
}

import { GenerateReportCardsUseCase } from "../../src/modules/report-cards/usecases/generate-report-cards.usecase";
/** The generate use case wired to the in-memory revisions store. */
export function generateUc(fr: { repo: any; rows: any[]; builder: any }, audit: any) {
	const lc = lifecycleOf(fr as any, audit);
	return { uc: new GenerateReportCardsUseCase({ reportCardsRepository: fr.repo, reportCardBuilder: fr.builder, reportCardLifecycleService: lc.lifecycle, auditService: audit }, w => w()), lc };
}
export const noRevisions: any = { releasedOf: async () => new Map(), currentReleased: async () => new Map(), releasedHistory: async () => [] };
