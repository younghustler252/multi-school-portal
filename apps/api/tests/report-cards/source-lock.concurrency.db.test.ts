/*
| R2.2 piece 5 (REM-010): source mutation versus report release, on a REAL PostgreSQL school, with two independent database connections
| (two connections of the app's tenant pool, driven by the PRODUCTION writer code and the PRODUCTION release service). Nothing about the locks is mocked.
|
| TOPOLOGY. connection W runs the source writer, connection R runs the release, a third pool only looks at pg_locks and holds a test gate.
|   WRITER FIRST : the gate is closed, a trigger on the written table makes the writer wait on it AFTER the writer's own code took its shared source lock
|                  (so the writer is demonstrably in flight, holding the lock, uncommitted). The release is started. It must be seen WAITING for the exclusive
|                  lock in pg_locks. Then the gate opens: the writer commits, and only then does the release read the sources.
|   RELEASE FIRST: the release is paused inside its transaction (after its exclusive lock, when it reads the fingerprint). The writer is started. It must be seen
|                  WAITING for the shared lock in pg_locks. Then the release continues and commits, and only then does the writer proceed.
| Order is decided by these signals, never by sleeping. The poll timeout is only a guard that turns a hang into a clear failure.
*/
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Pool, PoolClient } from "pg";
import { dbTestsEnabled, skipReason } from "../helpers/test-database";
import { staleness } from "../../src/modules/report-cards/domain/report-card.policy";
import { snapshotOf } from "../../src/modules/report-cards/repositories/card-table";
import { ClassRepositoryImpl } from "../../src/modules/classes/repositories/class.repository.impl";
import { ClassMapper, SubjectMapper, ClassSubjectMapper, ClassProgressionMapper } from "../../src/modules/classes/mappers/class.mapper";
import { EnrolmentRepositoryImpl } from "../../src/modules/enrolment/repositories/enrolment.repository.impl";
import { EnrolmentMapper } from "../../src/modules/enrolment/mappers/enrolment.mapper";
import { db, generateCards, gradesAccess, openObserver, releaseAll, seedSource, Source, wire } from "./source-fixture";

const GUARD_MS = 20_000;
const GATE_KEY = "7700000001";   // the test's own advisory key; it cannot collide with a hashtextextended() key in practice

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function until(what: string, probe: () => Promise<boolean>): Promise<void> {
	const end = Date.now() + GUARD_MS;
	while (Date.now() < end) { if (await probe()) return; await sleep(20); }
	throw new Error(`timed out (possible deadlock): ${what}`);
}
/** A promise plus the function that settles it: the test, not the clock, decides when something proceeds. */
function gate() { let open!: () => void; const opened = new Promise<void>(r => { open = r; }); return { opened, open }; }

describe("report source lock: source writers versus release (real PostgreSQL, two connections)", { skip: dbTestsEnabled ? false : skipReason }, () => {
	let observer: Pool, holder: PoolClient, S: Source;
	const events: string[] = [];

	/** Independent of production code on purpose: this is the DOCUMENTED key. */
	async function sourceLockRows(granted: boolean, mode: "ShareLock" | "ExclusiveLock"): Promise<number> {
		return (await observer.query(
			`SELECT count(*)::int AS n FROM pg_locks l, (SELECT hashtextextended('report-sources:' || $1::text || ':' || $2::text, 0) AS key) k
			  WHERE l.locktype = 'advisory' AND l.objsubid = 1 AND l.granted = $3::boolean AND l.mode = $4
			    AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
			    AND l.classid::bigint = ((k.key >> 32) & 4294967295) AND l.objid::bigint = (k.key & 4294967295)`, [S.classId, S.termId, granted, mode])).rows[0].n;
	}
	const waitingOnGate = async () => (await observer.query(`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND objsubid = 1 AND ((classid::bigint << 32) | objid::bigint) = ${GATE_KEY}`)).rows[0].n as number;

	async function installPause(table: string, event: "INSERT" | "UPDATE" | "DELETE") {
		const c = await observer.connect();
		try {
			await c.query(`SET search_path TO "${S.school.schemaName}"`);
			await c.query(`CREATE OR REPLACE FUNCTION test_pause() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock_shared(${GATE_KEY}); RETURN COALESCE(NEW, OLD); END $$`);
			await c.query(`CREATE TRIGGER test_pause BEFORE ${event} ON "${table}" FOR EACH ROW EXECUTE FUNCTION test_pause()`);
		} finally { c.release(); }
	}

	beforeEach(async () => { events.length = 0; observer = openObserver(); holder = await observer.connect(); });
	afterEach(async () => {
		await holder.query(`SELECT pg_advisory_unlock_all()`).catch(() => undefined); holder.release();
		await S?.school.drop().catch(() => undefined);
		await observer.end();
	});

	/*
	| One race. `writer` is the production writer; `trigger` says which table write the writer is held at (writer first).
	| Returns what the release returned and the order the two committed in.
	*/
	async function race(order: "writer-first" | "release-first", writer: () => Promise<unknown>, trigger: { table: string; event: "INSERT" | "UPDATE" | "DELETE" }, ids: string[], releaseGate = gate()) {
		let releasePromise: Promise<any>, writerPromise: Promise<unknown>;
		const track = <T>(name: string, p: Promise<T>) => p.then(v => { events.push(`${name} committed`); return v; });
		if (order === "writer-first") {
			await installPause(trigger.table, trigger.event);
			await holder.query(`SELECT pg_advisory_lock(${GATE_KEY})`);                     // close the gate
			writerPromise = track("writer", S.school.run(writer));
			await until("the writer is held mid-transaction at the gate", async () => (await waitingOnGate()) === 1);
			assert.ok(await sourceLockRows(true, "ShareLock") >= 1, "the writer holds the SHARED source lock while it is in flight");
			releasePromise = track("release", releaseAll(S, wire(), ids));
			await until("the release waits for the exclusive lock behind the in-flight writer", async () => (await sourceLockRows(false, "ExclusiveLock")) === 1);
			assert.deepEqual(events, [], "neither side has committed while the writer holds the lock");
			await holder.query(`SELECT pg_advisory_unlock(${GATE_KEY})`);                   // open the gate
		} else {
			const inside = gate();
			const t = wire({ pauseInRelease: async () => { inside.open(); await releaseGate.opened; } });
			releasePromise = track("release", releaseAll(S, t, ids));
			await inside.opened;
			assert.equal(await sourceLockRows(true, "ExclusiveLock"), 1, "the release holds the EXCLUSIVE source lock while it reads and releases");
			writerPromise = track("writer", S.school.run(writer));
			await until("the writer waits for the shared lock behind the release", async () => (await sourceLockRows(false, "ShareLock")) >= 1);
			assert.deepEqual(events, [], "neither side has committed while the release holds the lock");
			releaseGate.open();
		}
		const [written, released] = await Promise.all([writerPromise.then(v => v), releasePromise]);
		return { written, released, outcomes: released.outcomes as Array<{ id: string; ok: boolean; reason?: string; detail?: string[] }> };
	}

	const classRepo = () => new ClassRepositoryImpl({ classMapper: new ClassMapper(), subjectMapper: new SubjectMapper(), classSubjectMapper: new ClassSubjectMapper(), classProgressionMapper: new ClassProgressionMapper() } as any);
	const enrolRepo = () => new EnrolmentRepositoryImpl({ enrolmentMapper: new EnrolmentMapper() } as any);
	const states = (ids: string[]) => S.school.run(() => db().reportCard.findMany({ where: { id: { in: ids } }, include: { releasedRevision: true, openRevision: true }, orderBy: { id: "asc" } }));
	const sheetStatus = (id: string) => S.school.run(async () => (await db().resultSheet.findUnique({ where: { id } }))?.status ?? null);
	/** Is a released revision out of date against the sources as they are NOW? */
	async function releasedAreStale(ids: string[]) {
		const t = wire();
		return S.school.run(async () => {
			const now = await t.builder.currentFingerprint(S.classId, S.termId);
			return (await db().reportCard.findMany({ where: { id: { in: ids } }, include: { releasedRevision: true } })).map((c: any) => staleness(snapshotOf({ snapshot: c.releasedRevision.snapshot }), now).stale);
		});
	}
	const allReleased = (rows: any[]) => rows.every(r => r.releasedRevision?.status === "released" && r.openRevisionId === null);
	const noneReleased = (rows: any[]) => rows.every(r => r.releasedRevisionId === null && r.openRevision?.status === "approved");
	const stale = (o: Array<{ ok: boolean; reason?: string }>) => o.every(x => !x.ok && x.reason === "stale");
	const allOk = (o: Array<{ ok: boolean }>) => o.every(x => x.ok);

	/* ───────────── 1. a mark sheet is reopened ───────────── */
	describe("1. sheet reopen versus release", () => {
		const reopen = () => wire().sheets.execute("reopen", S.school.schoolId, S.maths.csId, { reason: "typo" }, gradesAccess(), { userId: "user-admin" });

		it("writer first: the sheet is reopened and committed, then the release sees it and refuses every stale card", async () => {
			S = await seedSource({ englishSheet: "none" }); const ids = await generateCards(S, wire());
			const r = await race("writer-first", reopen, { table: "ResultSheet", event: "UPDATE" }, ids);
			assert.deepEqual(events, ["writer committed", "release committed"]);
			assert.ok(stale(r.outcomes), JSON.stringify(r.outcomes));
			assert.match(r.outcomes[0].detail![0], /reopened/);
			assert.ok(noneReleased(await states(ids)), "nothing was released against the reopened sheet");
			assert.equal(await sheetStatus(S.maths.sheetId), "draft");
		});
		it("release first: the release commits against the sheet as it was, then the reopen proceeds and the released cards are flagged outdated", async () => {
			S = await seedSource({ englishSheet: "none" }); const ids = await generateCards(S, wire());
			const r = await race("release-first", reopen, { table: "ResultSheet", event: "UPDATE" }, ids);
			assert.deepEqual(events, ["release committed", "writer committed"]);
			assert.ok(allOk(r.outcomes), JSON.stringify(r.outcomes));
			assert.ok(allReleased(await states(ids)));
			assert.equal(await sheetStatus(S.maths.sheetId), "draft");
			assert.deepEqual(await releasedAreStale(ids), [true, true, true], "PD-10 flag_outdated: still released, now marked outdated");
		});
	});

	/* ───────────── 2. a mark sheet is published or locked ───────────── */
	describe("2. sheet publish and lock versus release", () => {
		const publishEnglish = () => wire().sheets.execute("publish", S.school.schoolId, S.english.csId, {}, gradesAccess(), { userId: "user-admin" });
		const lockMaths = () => wire().sheets.execute("lock", S.school.schoolId, S.maths.csId, {}, gradesAccess(), { userId: "user-admin" });

		it("publish, writer first: the new publication is committed, so the release refuses the stale cards", async () => {
			S = await seedSource({ englishSheet: "approved" }); const ids = await generateCards(S, wire());
			const r = await race("writer-first", publishEnglish, { table: "ResultSheet", event: "UPDATE" }, ids);
			assert.deepEqual(events, ["writer committed", "release committed"]);
			assert.ok(stale(r.outcomes), JSON.stringify(r.outcomes));
			assert.match(r.outcomes[0].detail![0], /More subjects were published/);
			assert.ok(noneReleased(await states(ids)));
			assert.equal(await sheetStatus(S.english.sheetId!), "published");
		});
		it("publish, release first: the release commits the cards without English, then the publish proceeds and the cards are flagged outdated", async () => {
			S = await seedSource({ englishSheet: "approved" }); const ids = await generateCards(S, wire());
			const r = await race("release-first", publishEnglish, { table: "ResultSheet", event: "UPDATE" }, ids);
			assert.deepEqual(events, ["release committed", "writer committed"]);
			assert.ok(allOk(r.outcomes), JSON.stringify(r.outcomes));
			assert.ok(allReleased(await states(ids)));
			assert.equal(await sheetStatus(S.english.sheetId!), "published");
			assert.deepEqual(await releasedAreStale(ids), [true, true, true]);
		});
		it("lock, writer first: a locked sheet stays visible and keeps its publication, so the release still goes through (after the lock committed)", async () => {
			S = await seedSource({ englishSheet: "none" }); const ids = await generateCards(S, wire());
			const r = await race("writer-first", lockMaths, { table: "ResultSheet", event: "UPDATE" }, ids);
			assert.deepEqual(events, ["writer committed", "release committed"]);
			assert.ok(allOk(r.outcomes), JSON.stringify(r.outcomes));
			assert.equal(await sheetStatus(S.maths.sheetId), "locked");
			assert.ok(allReleased(await states(ids)));
		});
		it("lock, release first: the release commits, then the lock proceeds", async () => {
			S = await seedSource({ englishSheet: "none" }); const ids = await generateCards(S, wire());
			const r = await race("release-first", lockMaths, { table: "ResultSheet", event: "UPDATE" }, ids);
			assert.deepEqual(events, ["release committed", "writer committed"]);
			assert.ok(allOk(r.outcomes), JSON.stringify(r.outcomes));
			assert.equal(await sheetStatus(S.maths.sheetId), "locked");
			assert.deepEqual(await releasedAreStale(ids), [false, false, false], "locking does not change what the cards were built from");
		});
	});

	/* ───────────── 3. the first sheet of a class subject is created ───────────── */
	describe("3. first sheet creation versus release", () => {
		const createEnglishSheet = () => wire().grades.createSheet(S.english.csId, [{ position: 1, name: "CA", kind: "ca", maxScore: 40 }, { position: 2, name: "Exam", kind: "exam", maxScore: 60 }]);
		const englishSheets = () => S.school.run(() => db().resultSheet.count({ where: { classSubjectId: S.english.csId } }));

		it("writer first: the sheet row is committed first; a draft sheet is not report source data, so the release still goes through", async () => {
			S = await seedSource({ englishSheet: "none" }); const ids = await generateCards(S, wire());
			const r = await race("writer-first", createEnglishSheet, { table: "ResultSheet", event: "INSERT" }, ids);
			assert.deepEqual(events, ["writer committed", "release committed"]);
			assert.ok(allOk(r.outcomes), JSON.stringify(r.outcomes));
			assert.equal(await englishSheets(), 1);
			assert.ok(allReleased(await states(ids)));
		});
		it("release first: the release commits, then the sheet is created (inside a transaction, after the shared lock)", async () => {
			S = await seedSource({ englishSheet: "none" }); const ids = await generateCards(S, wire());
			const r = await race("release-first", createEnglishSheet, { table: "ResultSheet", event: "INSERT" }, ids);
			assert.deepEqual(events, ["release committed", "writer committed"]);
			assert.ok(allOk(r.outcomes), JSON.stringify(r.outcomes));
			assert.equal(await englishSheets(), 1);
			assert.deepEqual(await releasedAreStale(ids), [false, false, false]);
		});
		it("two people opening the same first sheet at once get ONE sheet (no unique-violation, no aborted transaction)", async () => {
			S = await seedSource({ englishSheet: "none" });
			const parts = [{ position: 1, name: "CA", kind: "ca", maxScore: 40 }];
			const made = await Promise.all([1, 2, 3, 4].map(() => S.school.run(() => wire().grades.createSheet(S.english.csId, parts))));
			assert.equal(new Set(made.map((m: any) => m.id)).size, 1);
			assert.equal(await englishSheets(), 1);
		});
	});

	/* ───────────── 4. the class subject set changes ───────────── */
	describe("4. class subject insertion and deletion versus release", () => {
		const insert = () => classRepo().assignSubject({ classId: S.classId, subjectId: S.extra.subjectId, staffId: S.staffId, termId: S.termId, assignedVia: "manual" as any });
		const remove = () => classRepo().removeSubject(S.english.csId);
		const subjectCount = () => S.school.run(() => db().classSubject.count({ where: { classId: S.classId, termId: S.termId } }));

		it("insert, writer first: the new subject is committed, the release refuses the stale cards (the subject set changed)", async () => {
			S = await seedSource({ englishSheet: "none" }); const ids = await generateCards(S, wire());
			const r = await race("writer-first", insert, { table: "ClassSubject", event: "INSERT" }, ids);
			assert.deepEqual(events, ["writer committed", "release committed"]);
			assert.ok(stale(r.outcomes), JSON.stringify(r.outcomes));
			assert.match(r.outcomes[0].detail![0], /subjects of this class changed/);
			assert.ok(noneReleased(await states(ids)));
			assert.equal(await subjectCount(), 3);
		});
		it("insert, release first: the release commits, then the subject is inserted and the cards are flagged outdated", async () => {
			S = await seedSource({ englishSheet: "none" }); const ids = await generateCards(S, wire());
			const r = await race("release-first", insert, { table: "ClassSubject", event: "INSERT" }, ids);
			assert.deepEqual(events, ["release committed", "writer committed"]);
			assert.ok(allOk(r.outcomes), JSON.stringify(r.outcomes));
			assert.ok(allReleased(await states(ids)));
			assert.equal(await subjectCount(), 3);
			assert.deepEqual(await releasedAreStale(ids), [true, true, true]);
		});
		it("delete, writer first: the subject is gone before the release reads, so the release refuses the stale cards", async () => {
			S = await seedSource({ englishSheet: "none" }); const ids = await generateCards(S, wire());
			const r = await race("writer-first", remove, { table: "ClassSubject", event: "DELETE" }, ids);
			assert.deepEqual(events, ["writer committed", "release committed"]);
			assert.ok(stale(r.outcomes), JSON.stringify(r.outcomes));
			assert.ok(noneReleased(await states(ids)));
			assert.equal(await subjectCount(), 1);
		});
		it("delete, release first: the release commits with the subject present, then the subject is deleted", async () => {
			S = await seedSource({ englishSheet: "none" }); const ids = await generateCards(S, wire());
			const r = await race("release-first", remove, { table: "ClassSubject", event: "DELETE" }, ids);
			assert.deepEqual(events, ["release committed", "writer committed"]);
			assert.ok(allOk(r.outcomes), JSON.stringify(r.outcomes));
			assert.ok(allReleased(await states(ids)));
			assert.equal(await subjectCount(), 1);
			assert.deepEqual(await releasedAreStale(ids), [true, true, true]);
		});
	});

	/* ───────────── 5. the class list changes ───────────── */
	describe("5. enrolment and class membership versus release", () => {
		const enrolNew = () => enrolRepo().transaction(async tx => { await tx.lockAndCount(S.classId, S.termId); return tx.create({ studentId: S.extra.studentId, classId: S.classId, termId: S.termId } as any); });
		const withdrawC = () => enrolRepo().transaction(tx => tx.update(S.enrolments.c, { status: "withdrawn" } as any));
		const onList = () => S.school.run(() => db().enrolment.count({ where: { classId: S.classId, termId: S.termId, status: { in: ["active", "completed"] } } }));

		it("new enrolment, writer first: the student is on the list before the release reads, so the release refuses the stale cards", async () => {
			S = await seedSource({ englishSheet: "none" }); const ids = await generateCards(S, wire());
			const r = await race("writer-first", enrolNew, { table: "Enrolment", event: "INSERT" }, ids);
			assert.deepEqual(events, ["writer committed", "release committed"]);
			assert.ok(stale(r.outcomes), JSON.stringify(r.outcomes));
			assert.match(r.outcomes[0].detail![0], /class list changed/);
			assert.ok(noneReleased(await states(ids)));
			assert.equal(await onList(), 4);
		});
		it("new enrolment, release first: the release commits for the list it saw, then the student is enrolled and the cards are flagged outdated", async () => {
			S = await seedSource({ englishSheet: "none" }); const ids = await generateCards(S, wire());
			const r = await race("release-first", enrolNew, { table: "Enrolment", event: "INSERT" }, ids);
			assert.deepEqual(events, ["release committed", "writer committed"]);
			assert.ok(allOk(r.outcomes), JSON.stringify(r.outcomes));
			assert.ok(allReleased(await states(ids)));
			assert.equal(await onList(), 4);
			assert.deepEqual(await releasedAreStale(ids), [true, true, true]);
		});
		it("withdrawal, writer first: the student leaves the list first, so the release refuses the stale cards", async () => {
			S = await seedSource({ englishSheet: "none" }); const ids = await generateCards(S, wire());
			const r = await race("writer-first", withdrawC, { table: "Enrolment", event: "UPDATE" }, ids);
			assert.deepEqual(events, ["writer committed", "release committed"]);
			assert.ok(stale(r.outcomes), JSON.stringify(r.outcomes));
			assert.ok(noneReleased(await states(ids)));
			assert.equal(await onList(), 2);
		});
		it("withdrawal, release first: the release commits, then the student is withdrawn and the cards are flagged outdated", async () => {
			S = await seedSource({ englishSheet: "none" }); const ids = await generateCards(S, wire());
			const r = await race("release-first", withdrawC, { table: "Enrolment", event: "UPDATE" }, ids);
			assert.deepEqual(events, ["release committed", "writer committed"]);
			assert.ok(allOk(r.outcomes), JSON.stringify(r.outcomes));
			assert.ok(allReleased(await states(ids)));
			assert.equal(await onList(), 2);
			assert.deepEqual(await releasedAreStale(ids), [true, true, true]);
		});
		it("moving a student to another class locks BOTH class lists (the enrolment row first)", async () => {
			S = await seedSource({ englishSheet: "none" });
			const other = await S.school.run(async () => (await db().class.create({ data: { name: "JSS 2", branchId: S.branchId } })).id as string);
			await installPause("Enrolment", "UPDATE");
			await holder.query(`SELECT pg_advisory_lock(${GATE_KEY})`);
			const moving = S.school.run(() => enrolRepo().transaction(tx => tx.update(S.enrolments.a, { classId: other } as any)));
			await until("the move is held mid-transaction", async () => (await waitingOnGate()) === 1);
			const held = async (classId: string) => (await observer.query(
				`SELECT count(*)::int AS n FROM pg_locks l, (SELECT hashtextextended('report-sources:' || $1::text || ':' || $2::text, 0) AS key) k
				  WHERE l.locktype='advisory' AND l.objsubid=1 AND l.granted AND l.mode='ShareLock' AND l.classid::bigint = ((k.key >> 32) & 4294967295) AND l.objid::bigint = (k.key & 4294967295)`, [classId, S.termId])).rows[0].n;
			assert.equal(await held(S.classId), 1, "the class it leaves"); assert.equal(await held(other), 1, "the class it joins");
			await holder.query(`SELECT pg_advisory_unlock(${GATE_KEY})`); await moving;
		});
	});

	/* ───────────── the protocol itself ───────────── */
	describe("protocol", () => {
		it("source writers do not block each other (two writers hold the shared lock at the same time)", async () => {
			S = await seedSource({ englishSheet: "none" });
			const extra = await S.school.run(async () => (await db().subject.create({ data: { name: "Art" } })).id as string);
			await installPause("ClassSubject", "INSERT");
			await holder.query(`SELECT pg_advisory_lock(${GATE_KEY})`);
			const add = (subjectId: string) => S.school.run(() => classRepo().assignSubject({ classId: S.classId, subjectId, staffId: S.staffId, termId: S.termId, assignedVia: "manual" as any }));
			const w1 = add(S.extra.subjectId), w2 = add(extra);
			await until("both writers are in flight at the same time", async () => (await waitingOnGate()) === 2);
			assert.equal(await sourceLockRows(true, "ShareLock"), 2, "two granted shared locks on the same class and term");
			await holder.query(`SELECT pg_advisory_unlock(${GATE_KEY})`); await Promise.all([w1, w2]);
		});
		it("a writer that fails and rolls back leaves no lock behind (the lock is transaction-scoped)", async () => {
			S = await seedSource({ englishSheet: "none" });
			await assert.rejects(() => S.school.run(() => classRepo().assignSubject({ classId: S.classId, subjectId: S.extra.subjectId, staffId: "no-such-staff", termId: S.termId, assignedVia: "manual" as any })));
			assert.equal(await sourceLockRows(true, "ShareLock"), 0);
			assert.equal(await sourceLockRows(false, "ShareLock"), 0);
			const ids = await generateCards(S, wire());
			assert.ok(allOk((await releaseAll(S, wire(), ids)).outcomes), "and a release can take the exclusive lock straight away");
		});
		it("a release for a stale card still ends cleanly and frees the exclusive lock", async () => {
			S = await seedSource({ englishSheet: "none" }); const ids = await generateCards(S, wire());
			await S.school.run(() => wire().sheets.execute("reopen", S.school.schoolId, S.maths.csId, { reason: "x" }, gradesAccess(), { userId: "user-admin" }));
			const r = await releaseAll(S, wire(), ids);
			assert.ok(stale(r.outcomes as any));
			assert.equal(await sourceLockRows(true, "ExclusiveLock"), 0);
		});
	});
});
