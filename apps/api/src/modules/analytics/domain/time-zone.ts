/*
|--------------------------------------------------------------------------
| TIME ZONE UTILITIES (pure: no database, no clock)
| Everything Analytics needs to turn a school-local calendar day into UTC instants, using IANA zone rules (Intl).
|
|   - A "local date" is a plain `YYYY-MM-DD` string. It has no zone and no time, and calendar arithmetic on it never
|     touches Date objects in the machine's zone.
|   - An "instant" is a UTC millisecond number (what a TIMESTAMP(3) column holds).
|   - A local day is NOT always 24 hours (daylight-saving zones, zone rule changes), so day boundaries are always
|     computed, never added as 86,400,000 ms.
|   - Ranges are half-open: [start, end).
|
| Nonexistent local midnight (a zone that skips 00:00 on a spring-forward day): the day starts at the first instant
| that exists on or after that wall time. Ambiguous local midnight (clocks go back across 00:00): the earlier of the
| two instants is used.
|--------------------------------------------------------------------------
*/

export const DAY_MS = 86_400_000;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export type WeekStart = "monday" | "sunday" | "saturday";

export interface LocalDateParts { year: number; month: number; day: number }

/** True when the string is a real calendar date written as YYYY-MM-DD (rejects 2026-02-30). */
export function isLocalDate(value: unknown): value is string {
    if (typeof value !== "string") return false;
    const m = DATE_RE.exec(value);
    if (!m) return false;
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    const t = new Date(Date.UTC(y, mo - 1, d));
    return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}

export function parseLocalDate(value: string): LocalDateParts {
    if (!isLocalDate(value)) throw new RangeError(`Not a valid date: ${value}`);
    const m = DATE_RE.exec(value)!;
    return { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0");
export const formatLocalDate = (p: LocalDateParts): string => `${pad(p.year, 4)}-${pad(p.month)}-${pad(p.day)}`;

const dayNumber = (value: string): number => { const p = parseLocalDate(value); return Math.round(Date.UTC(p.year, p.month - 1, p.day) / DAY_MS); };
const fromDayNumber = (n: number): string => { const d = new Date(n * DAY_MS); return formatLocalDate({ year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() }); };

/** Calendar arithmetic on a local date. */
export const addDays = (value: string, days: number): string => fromDayNumber(dayNumber(value) + days);

/** Whole calendar days from `a` to `b` (b - a). Negative when b is earlier. */
export const daysBetween = (a: string, b: string): number => dayNumber(b) - dayNumber(a);

export const compareLocalDates = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);   // YYYY-MM-DD sorts as text

/** 0 = Sunday ... 6 = Saturday. */
export const weekdayOf = (value: string): number => { const p = parseLocalDate(value); return new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay(); };

const WEEK_START_INDEX: Record<WeekStart, number> = { sunday: 0, monday: 1, saturday: 6 };

/** The first day of the week (per `weekStart`) that contains the date. */
export function startOfWeek(value: string, weekStart: WeekStart = "monday"): string {
    const back = (weekdayOf(value) - WEEK_START_INDEX[weekStart] + 7) % 7;
    return addDays(value, -back);
}

export const startOfMonth = (value: string): string => { const p = parseLocalDate(value); return formatLocalDate({ year: p.year, month: p.month, day: 1 }); };
export const startOfNextMonth = (value: string): string => {
    const p = parseLocalDate(value);
    return p.month === 12 ? formatLocalDate({ year: p.year + 1, month: 1, day: 1 }) : formatLocalDate({ year: p.year, month: p.month + 1, day: 1 });
};

// ── IANA zones ────────────────────────────────────────────────────────────

const formatters = new Map<string, Intl.DateTimeFormat>();
const formatterFor = (timeZone: string): Intl.DateTimeFormat => {
    let f = formatters.get(timeZone);
    if (!f) {
        f = new Intl.DateTimeFormat("en-US", {
            timeZone, hourCycle: "h23", era: "short",
            year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
        });
        formatters.set(timeZone, f);
    }
    return f;
};

/** True for a real IANA identifier ("Africa/Lagos", or "UTC"). Abbreviations such as "WAT" or "EST" are rejected. */
export function isValidIanaTimeZone(value: unknown): value is string {
    if (typeof value !== "string") return false;
    if (value !== "UTC" && !value.includes("/")) return false;
    try { formatterFor(value); return true; } catch { return false; }
}

interface Wall { year: number; month: number; day: number; hour: number; minute: number; second: number }

function wallClockAt(utcMs: number, timeZone: string): Wall {
    const parts = formatterFor(timeZone).formatToParts(new Date(utcMs));
    const get = (t: string) => Number(parts.find(p => p.type === t)!.value);
    const era = parts.find(p => p.type === "era")!.value;
    const y = get("year");
    return { year: /^B/i.test(era) ? 1 - y : y, month: get("month"), day: get("day"), hour: get("hour"), minute: get("minute"), second: get("second") };
}

const wallAsUtcMs = (w: Wall): number => Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);

/** The zone's offset from UTC at an instant, in milliseconds (positive east of UTC). Whole-second precision. */
export function offsetMsAt(utcMs: number, timeZone: string): number {
    const whole = Math.floor(utcMs / 1000) * 1000;
    return wallAsUtcMs(wallClockAt(whole, timeZone)) - whole;
}

/** The local calendar date (YYYY-MM-DD) in `timeZone` at an instant. */
export function localDateAt(utcMs: number, timeZone: string): string {
    const w = wallClockAt(utcMs, timeZone);
    return formatLocalDate({ year: w.year, month: w.month, day: w.day });
}

/**
 * The first instant of a local calendar day in `timeZone` (its local 00:00, or the first existing instant after it
 * when the zone skips midnight). Returns UTC milliseconds.
 */
export function startOfLocalDayUtc(localDate: string, timeZone: string): number {
    const p = parseLocalDate(localDate);
    const wallMs = Date.UTC(p.year, p.month - 1, p.day);                       // the wall time read as if it were UTC
    const before = offsetMsAt(wallMs - DAY_MS, timeZone);
    const after  = offsetMsAt(wallMs + DAY_MS, timeZone);

    const matches = [...new Set([before, after])]
        .map(offset => wallMs - offset)
        .filter(candidate => {
            const w = wallClockAt(candidate, timeZone);
            return w.year === p.year && w.month === p.month && w.day === p.day && w.hour === 0 && w.minute === 0 && w.second === 0;
        });

    if (matches.length) return Math.min(...matches);                           // ambiguous midnight: the earlier instant
    return wallMs - before;                                                    // skipped midnight: the first instant after the gap
}

/** Length of one local day in milliseconds (23h, 24h, 25h around daylight-saving changes). */
export const localDayLengthMs = (localDate: string, timeZone: string): number =>
    startOfLocalDayUtc(addDays(localDate, 1), timeZone) - startOfLocalDayUtc(localDate, timeZone);

export interface UtcRange { startMs: number; endMs: number }          // [start, end)

/** A school-local date range [from, to) as UTC instants, in one zone. */
export const localRangeToUtc = (from: string, to: string, timeZone: string): UtcRange =>
    ({ startMs: startOfLocalDayUtc(from, timeZone), endMs: startOfLocalDayUtc(to, timeZone) });

export const toIso = (ms: number): string => new Date(ms).toISOString();
