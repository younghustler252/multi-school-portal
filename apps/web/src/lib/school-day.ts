const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** True for a real calendar day written "YYYY-MM-DD": month 13, 30 Feb, 31 Apr and 29 Feb in a non-leap year are all refused. */
export function isCalendarDay(value: string): boolean {
	const m = DAY.exec(value);
	if (!m) return false;
	const year = Number(m[1]), month = Number(m[2]), day = Number(m[3]);
	// setUTCFullYear (not Date.UTC) so years 0000-0099 are not shifted into 1900-1999; Date rolls an impossible day over, so compare it back.
	const date = new Date(0);
	date.setUTCFullYear(year, month - 1, day);
	return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

const LAGOS_PARTS = new Intl.DateTimeFormat("en-US", { timeZone: "Africa/Lagos", year: "numeric", month: "2-digit", day: "2-digit" });

/*
| Today's calendar day ("YYYY-MM-DD") in the school's time zone. The backend uses Africa/Lagos for "today" (a Nigeria-only v1 rule).
| Built from the formatter's year/month/day parts: the order and separators of a locale's formatted string are not a stable contract.
*/
export function todayInLagos(now: Date = new Date()): string {
	const parts = LAGOS_PARTS.formatToParts(now);
	const get = (type: "year" | "month" | "day") => parts.find((p) => p.type === type)?.value;
	const year = get("year"), month = get("month"), day = get("day");
	if (!year || !month || !day) throw new Error("Could not read today's date in Africa/Lagos");
	return `${year.padStart(4, "0")}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
}
