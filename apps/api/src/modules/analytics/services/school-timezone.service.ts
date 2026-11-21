import { ITimezoneHistoryRepository, RecordTimezoneChange } from "../repositories/timezone-history.repository";
import { ZoneRule } from "../domain/reporting-period";
import { isValidIanaTimeZone, localDateAt } from "../domain/time-zone";

/*
| A SCHOOL'S REPORTING TIME ZONES (past and present).
|   rules()    -> every zone the school has used, oldest first (what the reporting-period code splits a range by)
|   current()  -> the zone in force now (School.timezone)
|   today()    -> the school's local calendar date now
|   recordChange() -> called by the school update path when the zone changes, so history stays effective-dated
| A school with no recorded history gets one rule that applies from the beginning of time (its current zone).
| User devices never decide these boundaries: only the school's own zone does.
*/
interface Dependencies { timezoneHistoryRepository: ITimezoneHistoryRepository }
export interface ZoneContext { current: string; rules: ZoneRule[] }

export class SchoolTimeZoneService {
    private readonly now: () => number;
    constructor(private readonly d: Dependencies, options: { now?: () => number } = {}) { this.now = options.now ?? Date.now; }

    async context(schoolId: string): Promise<ZoneContext> {
        const [history, school] = await Promise.all([this.d.timezoneHistoryRepository.list(schoolId), this.d.timezoneHistoryRepository.currentZone(schoolId)]);
        if (!school) throw new Error(`School ${schoolId} not found`);

        const valid = history.filter(h => isValidIanaTimeZone(h.timezone));
        if (valid.length === 0) return { current: school.timezone, rules: [{ timeZone: school.timezone, effectiveFromMs: 0 }] };

        const rules = valid.map((h, i) => ({ timeZone: h.timezone, effectiveFromMs: i === 0 ? 0 : h.effectiveFrom.getTime() }));
        // School.timezone is authoritative for "now". If the history has not caught up with it (a change made outside the update path),
        // treat the current zone as starting now rather than rewriting the past.
        if (rules[rules.length - 1].timeZone !== school.timezone && isValidIanaTimeZone(school.timezone))
            rules.push({ timeZone: school.timezone, effectiveFromMs: this.now() });
        return { current: school.timezone, rules };
    }

    async today(schoolId: string, nowMs: number = this.now()): Promise<string> {
        const { current } = await this.context(schoolId);
        return localDateAt(nowMs, current);
    }

    recordChange(input: RecordTimezoneChange): Promise<void> { return this.d.timezoneHistoryRepository.recordChange(input); }
}
