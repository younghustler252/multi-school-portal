/*
| REM-010 architecture test: every known report source writer routes through the shared-lock helper, and no unknown writer exists.
| Static (reads the source text). The concurrency behaviour itself is proven by source-lock.concurrency.db.test.ts.
*/
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { EXEMPT, WRITERS, Writer, bodyOf, checkWriter } from "./source-writers.inventory";

const api = path.resolve(__dirname, "../..");
const read = (f: string) => readFileSync(path.join(api, f), "utf8");

describe("report source writers: architecture", () => {
	for (const w of WRITERS) it(`${w.file.split("/").slice(-1)[0]} :: ${w.name} (${w.what}) takes the shared source lock before it writes`, () => {
		assert.equal(checkWriter(read(w.file), w), null);
	});

	it("the release takes the exclusive lock as its FIRST statement, before it reads any card state", () => {
		const body = bodyOf(read("src/modules/report-cards/services/report-card-release.service.ts"), "return this.tx(async () =>")!;
		const lock = body.indexOf("lockSourcesForRelease("), firstRead = body.search(/\b(cardStates|snapshotFor|currentFingerprint|findMany|lockCards)\(/);
		assert.ok(lock > 0 && lock < firstRead, "lockSourcesForRelease must come before the first read");
		assert.match(read("src/infrastructure/database/report-source-lock.ts"), /acquire\(db, "exclusive"/);
	});

	it("multi-key locks are taken one awaited statement at a time over a canonically sorted key list, never by an unordered SELECT over a subquery", () => {
		const src = read("src/infrastructure/database/report-source-lock.ts");
		const body = bodyOf(src, "async function acquire")!;
		assert.match(body, /for \(const k of canonicalReportSourceKeys\(keys\)\)\s*\n?\s*await db\.\$executeRaw/);
		assert.ok(!/FROM \(SELECT DISTINCT|ORDER BY 1, 2/.test(src), "no lock function is invoked from an unordered outer SELECT");
		assert.match(src, /export const compareReportSourceKeys/);
	});

	it("an enrolment move takes its current and destination class as ONE lock set (EnrolmentRepositoryImpl.update and StudentRepositoryImpl.moveEnrolment)", () => {
		const enrol = bodyOf(read("src/modules/enrolment/repositories/enrolment.repository.impl.ts"), "update: async (id, data)")!;
		const stud = bodyOf(read("src/modules/students/repositories/student.repository.impl.ts"), "moveEnrolment: async")!;
		for (const [name, b] of [["enrolment update", enrol], ["student moveEnrolment", stud]] as const) {
			assert.match(b, /lockReportSourcesSharedForEnrolment\(raw, \w+, /, `${name}: destination passed to the enrolment lock call`);
			assert.ok(!/lockReportSourcesShared\(/.test(b), `${name}: no second, separate lock call for the destination class`);
		}
	});

	it("a use case that touches several classes takes all their locks first (update class, transfer, promotion)", () => {
		const first = (file: string, anchor: string) => { const src = read(file), at = src.indexOf(anchor); assert.ok(at >= 0, `${file}: anchor`); const b = src.slice(at); const lock = b.indexOf("lockSources("), other = b.search(/\blockAndCount\(|\.update\(|\.moveEnrolment\(|\.createMany\(/); assert.ok(lock >= 0 && lock < other, `${file}: lockSources before the first class-touching call`); };
		first("src/modules/enrolment/usecases/update-enrolment.usecase.ts", "enrolmentRepository.transaction(async tx =>");
		first("src/modules/students/usecases/transfer-student.usecase.ts", "const m = plan.moveEnrolment;");
		first("src/modules/enrolment/usecases/promotion.usecases.ts", "enrolmentRepository.transaction(async tx =>");
	});

	it("the advisory-lock functions are called with $executeRaw (they return void), never $queryRaw", () => {
		const src = read("src/infrastructure/database/report-source-lock.ts");
		assert.ok(!/queryRaw[^;]*pg_advisory/.test(src), "never $queryRaw for an advisory lock");
		assert.match(src, /pg_advisory_xact_lock_shared/); assert.match(src, /pg_advisory_xact_lock"/);
		assert.ok(!/pg_advisory_lock\(|pg_try_advisory|pg_advisory_unlock/.test(src), "transaction-scoped locks only");
	});

	it("the key text 'report-sources:' is built in ONE file only", () => {
		const out = execFileSync("grep", ["-rl", "report-sources:", "src", "--include=*.ts"], { cwd: api }).toString().trim().split("\n").filter(Boolean);
		assert.deepEqual(out, ["src/infrastructure/database/report-source-lock.ts"]);
	});

	it("no file writes a source table unless it is in the inventory or explicitly exempt (a new writer cannot be added silently)", () => {
		const files = execFileSync("grep", ["-rlE", String.raw`\b(resultSheet|classSubject|enrolment)\.(create|createMany|update|updateMany|delete|deleteMany|upsert)\(`, "src", "--include=*.ts", "--exclude-dir=generated"], { cwd: api }).toString().trim().split("\n").filter(Boolean);
		const known = new Set([...WRITERS.map(w => w.file), ...Object.keys(EXEMPT)]);
		assert.deepEqual(files.filter(f => !known.has(f)), [], "add the writer to tests/report-cards/source-writers.inventory.ts (see its header)");
		for (const [f, why] of Object.entries(EXEMPT)) assert.ok(why.length > 20, `${f} needs a real reason`);
	});

	describe("the checker itself fails for a bypass (known-bad sources)", () => {
		const w: Writer = { file: "fake.ts", name: "async remove", helpers: ["lockReportSourcesSharedForClassSubjects"], what: "fake" };
		it("a writer with no lock fails", () => assert.match(checkWriter("class X { async remove(id) { await this.prisma.classSubject.delete({ where: { id } }); } }", w)!, /never calls/));
		it("a writer that locks AFTER writing fails", () => assert.match(checkWriter("class X { async remove(id) { await db.classSubject.delete({}); await lockReportSourcesSharedForClassSubjects(db, [id]); } }", w)!, /BEFORE/));
		it("a writer with the wrong helper fails", () => assert.match(checkWriter("class X { async remove(id) { await lockReportSourcesShared(db, []); await db.classSubject.delete({}); } }", w)!, /none of/));
		it("a writer that locks first passes", () => assert.equal(checkWriter("class X { async remove(id) { await lockReportSourcesSharedForClassSubjects(db, [id]); await db.classSubject.delete({}); } }", w), null));
		it("a missing writer fails loudly", () => assert.match(checkWriter("class X {}", w)!, /out of date/));
	});
});
