import type { Access } from "../../../foundation/access.service";
import { NotFoundError } from "../../../shared/errors/domain.errors";
import { gradesViewWhere, sheetsViewWhere } from "../../grades/services/grades-scope";
import { AnalyticsAcademicsRepository, ClassSubjectInfo, ScaleBand, TermInfo } from "../repositories/analytics-academics.repository";
import { PUBLISHED_SHEET_STATUSES } from "../repositories/analytics-academics.repository.impl";
import type { AnalyticsReadRepository, Where } from "../repositories/analytics-read.repository";
import { SchoolTimeZoneService } from "../services/school-timezone.service";
import { AnalyticsAccess } from "../services/analytics-access.service";
import { resolveBranchFilter } from "../domain/analytics-scope";
import { analyticsErrors } from "../domain/analytics.errors";
import { DataQualityNote, metric, Metric, ratioPct } from "../domain/metrics";
import { addDays, compareLocalDates } from "../domain/time-zone";
import { AnalyticsAcademicsQueryType } from "../dtos/analytics.dto";
import { both, branchWhere, needs } from "./analytics-helpers";

/*
|--------------------------------------------------------------------------
| ACADEMIC ANALYTICS (Stage 3). Academic periods follow the school's calendar: a report covers ONE TERM (default: the current one).
| WHAT COUNTS: results on mark sheets that are published or locked (the grades module's own rule for what families may see);
| drafts, submitted and approved-but-unpublished sheets are in no figure and their number is reported. Rows without a total are left out.
| PASS: the band of the grading scale FROZEN on the sheet when it was published says whether a grade is a pass.
| SCOPE: the grades module's own helpers (all, branch, assigned subjects and led classes) intersected with the analytics scope.
|--------------------------------------------------------------------------
*/
interface Dependencies { analyticsAcademicsRepository: AnalyticsAcademicsRepository; analyticsReadRepository: AnalyticsReadRepository; schoolTimeZoneService: SchoolTimeZoneService }

const TREND_TERMS = 8;
const PUBLISHED_FRAGMENT: Where = { sheet: { status: { in: [...PUBLISHED_SHEET_STATUSES] } } };
const round2 = (n: number): number => Math.round(n * 100) / 100;

interface Acc { count: number; sum: number; pass: number; passKnown: number }
const blank = (): Acc => ({ count: 0, sum: 0, pass: 0, passKnown: 0 });
const add = (a: Acc, count: number, sum: number, isPass: boolean | undefined) => { a.count += count; a.sum += sum; if (isPass !== undefined) { a.passKnown += count; if (isPass) a.pass += count; } };
const avg = (a: Acc): Metric => metric(a.count === 0 ? null : round2(a.sum / a.count), a.count === 0 ? "no_published_results" : undefined);
const passRate = (a: Acc): Metric => metric(ratioPct(a.pass, a.passKnown), a.passKnown === 0 ? "no_pass_information" : undefined);

export interface AcademicRow { id: string; name: string; branch?: { id: string; name: string | null } | null; average: Metric; passRate: Metric; gradedCount: number }
const termDto = (t: TermInfo) => ({ id: t.id, name: t.name, session: t.sessionName, startDate: t.startDate, endDate: t.endDate, isCurrent: t.isCurrent });

export class AcademicsAnalyticsUseCase {
    constructor(private readonly d: Dependencies) {}

    async execute(access: Access, grant: AnalyticsAccess, query: AnalyticsAcademicsQueryType, nowMs: number = Date.now()) {
        needs(access, "grades.view");
        const repo = this.d.analyticsAcademicsRepository;
        const branchIds = resolveBranchFilter(grant.scope, query.branchId);
        const base = { scope: { level: grant.scope.level, branchIds: grant.scope.branchIds, branchFilter: branchIds }, generatedAt: new Date(nowMs).toISOString() };

        const term = await repo.term(query.termId);
        if (!term) {
            if (query.termId) throw new NotFoundError("Term");
            return { ...base, term: null, overall: null, byClass: [], bySubject: [], trend: [], dataQuality: [] as DataQualityNote[], status: { available: false, reason: "no_current_term" } };
        }

        // Plan history: a term that ended before the plan's lookback is refused (like a date range that starts too early).
        const today = await this.d.schoolTimeZoneService.today(grant.schoolId, nowMs);
        const lookback = grant.entitlements.lookbackDays;
        const earliest = lookback === null ? null : addDays(today, -lookback);
        if (earliest !== null && compareLocalDates(term.endDate, earliest) < 0) throw analyticsErrors.lookbackExceeded(lookback, earliest);

        const csFilter: Where = both(branchWhere(branchIds, "class"), both(query.classId ? { classId: query.classId } : {}, query.subjectId ? { subjectId: query.subjectId } : {}));
        const gradeBase: Where[] = [gradesViewWhere(access), PUBLISHED_FRAGMENT, { total: { not: null } }, ...(Object.keys(csFilter).length ? [{ classSubject: csFilter }] : [])];
        const gradeWhere: Where = { AND: [...gradeBase, { termId: term.id }] };

        const groups = await repo.gradeGroups(gradeWhere);
        const csIds = [...new Set(groups.map(g => g.classSubjectId))];
        const [info, scales, unpublished, branchNames] = await Promise.all([
            repo.classSubjects(csIds), repo.scales(csIds),
            repo.unpublishedSheetCount(both(sheetsViewWhere(access), csFilter), term.id), this.d.analyticsReadRepository.branchNames(),
        ]);
        const byCs = new Map<string, ClassSubjectInfo>(info.map(i => [i.id, i]));

        const overall = blank(), classes = new Map<string, Acc>(), subjects = new Map<string, Acc>();
        let passUnknownRows = 0;
        for (const g of groups) {
            const cs = byCs.get(g.classSubjectId);
            if (!cs) continue;
            const band = (scales.get(g.classSubjectId) as ScaleBand[] | null | undefined)?.find(b => b.grade === g.grade);
            const isPass = band ? band.isPass : undefined;
            if (isPass === undefined) passUnknownRows += g.count;
            add(overall, g.count, g.sum, isPass);
            add(classes.get(cs.classId) ?? classes.set(cs.classId, blank()).get(cs.classId)!, g.count, g.sum, isPass);
            add(subjects.get(cs.subjectId) ?? subjects.set(cs.subjectId, blank()).get(cs.subjectId)!, g.count, g.sum, isPass);
        }

        const classInfo = new Map<string, { name: string; branchId: string | null }>();
        const subjectInfo = new Map<string, string>();
        for (const i of info) { classInfo.set(i.classId, { name: i.className, branchId: i.branchId }); subjectInfo.set(i.subjectId, i.subjectName); }
        const byClass: AcademicRow[] = [...classes].map(([id, a]) => ({ id, name: classInfo.get(id)!.name, branch: classInfo.get(id)!.branchId ? { id: classInfo.get(id)!.branchId!, name: branchNames.get(classInfo.get(id)!.branchId!) ?? null } : null, average: avg(a), passRate: passRate(a), gradedCount: a.count })).sort((x, y) => x.name.localeCompare(y.name));
        const bySubject: AcademicRow[] = [...subjects].map(([id, a]) => ({ id, name: subjectInfo.get(id)!, average: avg(a), passRate: passRate(a), gradedCount: a.count })).sort((x, y) => x.name.localeCompare(y.name));

        // Trend across terms (average only): terms older than the plan's range are not shown, and that is said.
        const earlier = await repo.termsUpTo(term, TREND_TERMS);
        const shown = earliest === null ? earlier : earlier.filter(t => compareLocalDates(t.endDate, earliest) >= 0);
        const totals = new Map((await repo.termTotals({ AND: gradeBase }, shown.map(t => t.id))).map(t => [t.termId, t]));
        const trend = shown.map(t => { const x = totals.get(t.id); return { term: termDto(t), average: metric(!x || x.count === 0 ? null : round2(x.sum / x.count), !x || x.count === 0 ? "no_published_results" : undefined), gradedCount: x?.count ?? 0 }; });

        const notes: DataQualityNote[] = [];
        if (unpublished > 0) notes.push({ code: "ACADEMICS_UNPUBLISHED_SHEETS_EXCLUDED", message: `${unpublished} mark sheet(s) for this term are not published yet, so their results are in no figure.`, details: { count: unpublished } });
        if (passUnknownRows > 0) notes.push({ code: "ACADEMICS_PASS_UNKNOWN", message: `${passUnknownRows} result(s) could not be classified as pass or fail (no matching grade in the sheet's frozen scale) and are left out of pass rates.`, details: { count: passUnknownRows } });
        if (shown.length < earlier.length) notes.push({ code: "ACADEMICS_TREND_LIMITED_BY_PLAN", message: `${earlier.length - shown.length} earlier term(s) are older than your plan's historical range and are not shown.`, details: { hidden: earlier.length - shown.length } });

        return {
            ...base,
            term: termDto(term),
            filters: { classId: query.classId ?? null, subjectId: query.subjectId ?? null },
            overall: { average: avg(overall), passRate: passRate(overall), gradedCount: metric(overall.count), sheetsNotPublished: unpublished },
            byClass, bySubject, trend,
            dataQuality: notes,
            definition: "Averages use the total score of results on published or locked mark sheets for the term. A pass is a grade that the sheet's own grading scale (frozen when published) marks as a pass.",
        };
    }
}
