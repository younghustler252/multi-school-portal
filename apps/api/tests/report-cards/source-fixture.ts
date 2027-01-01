/*
| A REAL class for the source-lock tests: tenant school, one class, three students on its list, two class subjects (Maths with a published
| mark sheet, English as the test needs it) and the REAL report card services (real repositories, no in-memory stand-ins) over it.
| Only the audit log and the notifier are replaced. Everything else is the production code path.
*/
import { Pool } from "pg";
import { Access } from "../../src/foundation/access.service";
import { createTestSchool, mainBranchId, testDatabaseUrl, TestSchool } from "../helpers/test-database";
import { ReportCardsRepository } from "../../src/modules/report-cards/repositories/report-cards.repository";
import { ReportCardRevisionsRepository } from "../../src/modules/report-cards/repositories/report-card-revisions.repository";
import { ReportCardBuilder } from "../../src/modules/report-cards/services/report-card-builder.service";
import { ReportCardLifecycleService } from "../../src/modules/report-cards/services/report-card-lifecycle.service";
import { ReportCardReleaseService } from "../../src/modules/report-cards/services/report-card-release.service";
import { GenerateReportCardsUseCase } from "../../src/modules/report-cards/usecases/generate-report-cards.usecase";
import { GradesSheetsRepository } from "../../src/modules/grades/repositories/grades-sheets.repository";
import { SheetTransitionUseCase } from "../../src/modules/grades/usecases/sheet-transition.usecase";
import { admin, approveCards } from "./helpers";

export const PARTS = [{ position: 1, name: "CA", kind: "ca", maxScore: 40 }, { position: 2, name: "Exam", kind: "exam", maxScore: 60 }];
export const SCALE = [{ minScore: 0, grade: "F", remark: "Fail", isPass: false }, { minScore: 40, grade: "C", remark: "Credit", isPass: true }, { minScore: 70, grade: "A", remark: "Excellent", isPass: true }];
export const NOW = new Date("2026-10-05T09:00:00Z");
export const db = (): any => (require("../../src/infrastructure/database/prisma/prisma.client") as any).getTenantClient();

export interface Source {
	school: TestSchool; classId: string; termId: string; branchId: string;
	students: { a: string; b: string; c: string };
	enrolments: { a: string; b: string; c: string };
	maths: { csId: string; sheetId: string }; english: { csId: string; sheetId: string | null }; staffId: string; extra: { studentId: string; subjectId: string };
}

/** Marks for the three students (ca, exam), enough for a complete sheet. */
const MARKS: Record<"a" | "b" | "c", [number, number]> = { a: [30, 50], b: [20, 40], c: [10, 20] };

async function seedSheet(sheetId: string, csId: string, termId: string, students: Source["students"], status: "published" | "approved", publishedAt: Date | null) {
	const d = db();
	await d.resultSheet.create({ data: { id: sheetId, classSubjectId: csId, status, components: PARTS, scale: status === "published" ? SCALE : null, publishedAt, approvedAt: NOW } });
	let position = 0;
	for (const key of ["a", "b", "c"] as const) {
		const [ca, ex] = MARKS[key], total = ca + ex;
		const g = await d.grade.create({ data: { studentId: students[key], termId, classSubjectId: csId, sheetId, caScore: ca, examScore: ex, total, grade: total >= 70 ? "A" : total >= 40 ? "C" : "F", remark: "r", position: ++position, totalStudents: 3, isPublished: status === "published" } });
		await d.gradeScore.createMany({ data: [{ gradeId: g.id, position: 1, score: ca }, { gradeId: g.id, position: 2, score: ex }] });
	}
}

/** englishSheet: none (no sheet row yet), or an approved draft-stage sheet that can be published. */
export async function seedSource(opts: { englishSheet: "none" | "approved" } = { englishSheet: "none" }): Promise<Source> {
	const school = await createTestSchool();
	const src = await school.run(async () => {
		const d = db();
		const session = await d.session.create({ data: { name: "2026/2027", startDate: new Date("2026-09-01"), endDate: new Date("2027-07-01"), isCurrent: true } });
		const term = await d.term.create({ data: { sessionId: session.id, name: "first", startDate: new Date("2026-09-01"), endDate: new Date("2026-12-15"), isCurrent: true } });
		const branchId = await mainBranchId(d);
		const cls = await d.class.create({ data: { name: "JSS 1", level: "JSS", branchId } });
		const staff = await d.staff.create({ data: { firstName: "Bisi", lastName: "Teacher" } });
		const subj = async (name: string) => (await d.subject.create({ data: { name } })).id;
		const mathsSubject = await subj("Maths"), englishSubject = await subj("English"), extraSubject = await subj("Science");
		const students = {} as Source["students"], enrolments = {} as Source["enrolments"];
		for (const key of ["a", "b", "c"] as const) {
			const s = await d.student.create({ data: { firstName: key.toUpperCase(), lastName: "Pupil", branchId } });
			students[key] = s.id;
			enrolments[key] = (await d.enrolment.create({ data: { studentId: s.id, classId: cls.id, termId: term.id, status: "active" } })).id;
		}
		const extraStudent = await d.student.create({ data: { firstName: "D", lastName: "Pupil", branchId } });
		const maths = await d.classSubject.create({ data: { classId: cls.id, subjectId: mathsSubject, staffId: staff.id, termId: term.id } });
		const english = await d.classSubject.create({ data: { classId: cls.id, subjectId: englishSubject, staffId: staff.id, termId: term.id } });
		const mathsSheet = "00000000-0000-4000-8000-0000000000a1";
		await seedSheet(mathsSheet, maths.id, term.id, students, "published", new Date("2026-10-01T10:00:00Z"));
		let englishSheet: string | null = null;
		if (opts.englishSheet === "approved") { englishSheet = "00000000-0000-4000-8000-0000000000b2"; await seedSheet(englishSheet, english.id, term.id, students, "approved", null); }
		return { classId: cls.id, termId: term.id, branchId, students, enrolments, staffId: staff.id,
			maths: { csId: maths.id, sheetId: mathsSheet }, english: { csId: english.id, sheetId: englishSheet }, extra: { studentId: extraStudent.id, subjectId: extraSubject } };
	});
	return { school, ...src };
}

/** The real services. `pauseInRelease` runs INSIDE the release transaction, after the exclusive lock, when the fingerprint is read. */
export function wire(opts: { pauseInRelease?: () => Promise<void>; policy?: "flag_outdated" | "withdraw" } = {}) {
	const audit: any = { log: async () => undefined };
	const repo = new ReportCardsRepository();
	const grades = new GradesSheetsRepository();
	const builder = new ReportCardBuilder({ reportCardsRepository: repo, gradesSheetsRepository: grades });
	if (opts.pauseInRelease) {
		const real = builder.currentFingerprint.bind(builder);
		builder.currentFingerprint = async (classId: string, termId: string) => { await opts.pauseInRelease!(); return real(classId, termId); };
	}
	const revs = new ReportCardRevisionsRepository();
	const lifecycle = new ReportCardLifecycleService({ reportCardRevisionsRepository: revs, reportCardsRepository: repo, auditService: audit });
	const release = new ReportCardReleaseService({ reportCardsRepository: repo, reportCardRevisionsRepository: revs, reportCardBuilder: builder, reportCardLifecycleService: lifecycle });
	const generate = new GenerateReportCardsUseCase({ reportCardsRepository: repo, reportCardBuilder: builder, reportCardLifecycleService: lifecycle, auditService: audit });
	const sheets = new SheetTransitionUseCase({ gradesSheetsRepository: grades, auditService: audit, reportCardLifecycleService: lifecycle });
	return { audit, repo, grades, builder, revs, lifecycle, release, generate, sheets };
}

export const gradesAccess = (perms: Record<string, string> = { "grades.approve": "ALL", "grades.publish": "ALL", "grades.reopen": "ALL" }) =>
	new Access("school", "user-admin", "m1", "STAFF", "admin-staff", new Set(), false, new Map(Object.entries(perms)) as any);

export async function generateCards(s: Source, t: ReturnType<typeof wire>, classId = s.classId) {
	await s.school.run(() => t.generate.execute({ classId }, "sch", admin(), { userId: "teacher-1" }, NOW));
	return s.school.run(async () => (await db().reportCard.findMany({ where: { termId: s.termId, classId }, orderBy: { id: "asc" }, select: { id: true } })).map((c: any) => c.id as string));
}

/** A second class of the same term with its own three students, Maths and a published sheet, so a release can span two classes. */
export async function addClass(s: Source, name: string, sheetId: string): Promise<{ classId: string; students: Source["students"]; enrolments: Source["enrolments"] }> {
	return s.school.run(async () => {
		const d = db();
		const cls = await d.class.create({ data: { name, level: "JSS", branchId: s.branchId } });
		const mathsSubject = (await d.classSubject.findUniqueOrThrow({ where: { id: s.maths.csId } })).subjectId as string;
		const students = {} as Source["students"], enrolments = {} as Source["enrolments"];
		for (const key of ["a", "b", "c"] as const) {
			const st = await d.student.create({ data: { firstName: `${name}${key}`, lastName: "Pupil", branchId: s.branchId } });
			students[key] = st.id;
			enrolments[key] = (await d.enrolment.create({ data: { studentId: st.id, classId: cls.id, termId: s.termId, status: "active" } })).id;
		}
		const maths = await d.classSubject.create({ data: { classId: cls.id, subjectId: mathsSubject, staffId: s.staffId, termId: s.termId } });
		await seedSheet(sheetId, maths.id, s.termId, students, "published", new Date("2026-10-01T10:00:00Z"));
		return { classId: cls.id as string, students, enrolments };
	});
}

/** Releases the cards the only way that exists: they are submitted, reviewed and approved first (`approve: false` leaves them as they are, to prove the refusal). */
export const releaseAll = (s: Source, t: ReturnType<typeof wire>, ids: string[], o: { approve?: boolean; submitter?: string; actor?: string } = {}) =>
	s.school.run(async () => {
		if (o.approve !== false) await approveCards(t.lifecycle, ids, { submitter: o.submitter });
		return t.release.release({ ids, allowMissing: true, access: admin(), actor: { userId: o.actor ?? "publisher-1" }, now: NOW });
	});

/** A separate connection pool that only observes pg_locks and holds the test's gate lock. */
export const openObserver = () => new Pool({ connectionString: testDatabaseUrl, max: 3 });
