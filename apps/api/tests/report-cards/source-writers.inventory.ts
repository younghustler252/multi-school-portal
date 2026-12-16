/*
| INVENTORY OF REPORT SOURCE WRITERS (R2.2 piece 5, REM-010).
|
| A source writer is code that changes data a report card or class ranking is built from: published mark sheets, the class subjects of a class and term,
| and the class list (enrolments). Each one MUST take the shared source lock (infrastructure/database/report-source-lock.ts) BEFORE its first source write,
| in the same transaction. tests/report-cards/source-lock.architecture.test.ts reads the source files listed here and fails when:
|   - a listed writer does not call a shared-lock helper before its first write,
|   - a file that writes a source table is neither listed here nor in EXEMPT (so a NEW writer cannot be added silently).
|
| HOW TO ADD A NEW WRITER
|   1. Call a lockReportSourcesShared* helper first thing in the writer's transaction (before it reads or writes the source data).
|   2. Add one entry to WRITERS below: file, the method or function name (`name` is the text that starts the declaration), and which helper(s) it may use.
|   3. If a file only calls a locked writer's caller (for example rolloverInTx, called inside makeTermCurrent which holds the lock), add it to EXEMPT with the reason.
|   4. Add a two-connection race to tests/report-cards/source-lock.concurrency.db.test.ts when the writer changes what a release reads.
*/
export interface Writer { file: string; name: string; helpers: string[]; what: string }

const SHEET = ["lockReportSourcesShared"], CS = ["lockReportSourcesShared", "lockReportSourcesSharedForClassSubjects", "lockReportSourcesSharedForTerm"];
const ENR = ["lockReportSourcesShared", "lockReportSourcesSharedForEnrolment", "lockReportSourcesSharedForEnrolments", "order\\.shared", "order\\.enrolment", "order\\.completing"];   // order.* = EnrolmentLockOrder (P5-02: enrolment rows first)

export const WRITERS: Writer[] = [
	{ file: "src/modules/grades/usecases/sheet-transition.usecase.ts", name: "const transition", helpers: SHEET, what: "publish, lock, reopen, submit, approve a mark sheet" },
	{ file: "src/modules/grades/repositories/grades-sheets.repository.ts", name: "createSheet", helpers: ["lockReportSourcesSharedForClassSubjects"], what: "first creation of a mark sheet" },
	{ file: "src/modules/classes/repositories/class.repository.impl.ts", name: "async assignSubject", helpers: CS, what: "class subject created" },
	{ file: "src/modules/classes/repositories/class.repository.impl.ts", name: "async updateClassSubject", helpers: CS, what: "class subject (teacher) updated" },
	{ file: "src/modules/classes/repositories/class.repository.impl.ts", name: "async removeSubject", helpers: CS, what: "class subject deleted" },
	{ file: "src/modules/classes/repositories/class.repository.impl.ts", name: "async clearManualOverride", helpers: CS, what: "manual class subject override deleted" },
	{ file: "src/modules/classes/repositories/class.repository.impl.ts", name: "async createClassSubjects", helpers: CS, what: "class subjects created in bulk" },
	{ file: "src/modules/classes/repositories/class.repository.impl.ts", name: "async seedTermAssignments", helpers: CS, what: "class subjects seeded for a term" },
	{ file: "src/modules/enrolment/repositories/enrolment.repository.impl.ts", name: "lockAndCount", helpers: ENR, what: "capacity lock before an enrolment is written (class list)" },
	{ file: "src/modules/enrolment/repositories/enrolment.repository.impl.ts", name: "create:", helpers: ENR, what: "enrolment created" },
	{ file: "src/modules/enrolment/repositories/enrolment.repository.impl.ts", name: "createMany:", helpers: ENR, what: "enrolments created in bulk" },
	{ file: "src/modules/enrolment/repositories/enrolment.repository.impl.ts", name: "update:", helpers: ENR, what: "enrolment status or class changed" },
	{ file: "src/modules/enrolment/repositories/enrolment.repository.impl.ts", name: "completeActive:", helpers: ENR, what: "enrolments completed at term close" },
	{ file: "src/modules/students/repositories/student.repository.impl.ts", name: "lockAndCount:", helpers: ENR, what: "capacity lock before a student is enrolled" },
	{ file: "src/modules/students/repositories/student.repository.impl.ts", name: "enrol:", helpers: ENR, what: "student enrolled" },
	{ file: "src/modules/students/repositories/student.repository.impl.ts", name: "moveEnrolment:", helpers: ENR, what: "student moved between classes (both lists)" },
	{ file: "src/modules/students/repositories/student.repository.impl.ts", name: "if (reopen)", helpers: ENR, what: "completed enrolment reopened" },
	{ file: "src/modules/sessions/repositories/session.repository.impl.ts", name: "async makeTermCurrent", helpers: ["lockReportSourcesSharedForTerm"], what: "term roll-over (enrolments and class subjects of the new term)" },
];

/** Files that write a source table but are covered another way. The reason is mandatory. */
export const EXEMPT: Record<string, string> = {
	"src/modules/sessions/services/term-rollover.ts": "rolloverInTx runs only inside SessionRepositoryImpl.makeTermCurrent, which holds the term-wide shared lock (listed above)",
	"src/modules/grades/usecases/save-scores.usecase.ts": "edits DRAFT sheets only (canEditScores); a draft is not visible to report cards (isVisibleSheet is published or locked), so it is not report source data",
	"src/infrastructure/database/report-source-lock.ts": "the lock helper itself (raw reads of ClassSubject and Enrolment to resolve keys, no writes)",
};

/* ── checker ── */
const WRITE = /\b(?:resultSheet|classSubject|enrolment)\.(?:create|createMany|update|updateMany|delete|deleteMany|upsert)\(/;
const LOCK = /\b(?:lockReportSourcesShared\w*|order\.(?:shared|enrolment|sources|completing))\(/;

/** The text of the declaration that starts at `name`, up to its balanced closing brace. Skips the parameter list (it may hold `{}` in a type). */
export function bodyOf(source: string, name: string): string | null {
	const at = source.indexOf(name);
	if (at < 0) return null;
	let i = at + name.length;
	const next = (chars: string) => { while (i < source.length && !chars.includes(source[i])) i++; };
	next("({");
	if (source[i] === "(") { let p = 0; for (; i < source.length; i++) { if (source[i] === "(") p++; else if (source[i] === ")" && --p === 0) { i++; break; } } next("{"); }
	if (i >= source.length) return null;
	const start = i; let depth = 0;
	for (; i < source.length; i++) { if (source[i] === "{") depth++; else if (source[i] === "}" && --depth === 0) return source.slice(start, i + 1); }
	return null;
}

/** null when the writer is fine, otherwise why not. */
export function checkWriter(source: string, w: Writer): string | null {
	const body = bodyOf(source, w.name);
	if (body === null) return `cannot find "${w.name}" in ${w.file}: the inventory is out of date`;
	const lock = body.search(LOCK);
	if (lock < 0) return `${w.file} "${w.name}" (${w.what}) never calls a report source lock helper`;
	if (!w.helpers.some(h => new RegExp(`\\b${h}\\(`).test(body))) return `${w.file} "${w.name}" calls a lock helper, but none of ${w.helpers.join(", ")}`;
	const write = body.search(WRITE);
	if (write >= 0 && write < lock) return `${w.file} "${w.name}" writes source data BEFORE it takes the shared lock`;
	return null;
}
