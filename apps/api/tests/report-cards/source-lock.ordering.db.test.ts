/*
| R2.2 piece 5 review finding P5-01: multi-class source locks are taken in ONE canonical order, so a release that needs classes A and B
| cannot deadlock with a student move between them.
|
| Real PostgreSQL, independent connections, nothing about the locks is mocked. Order is established by what pg_locks shows (who is granted,
| who is waiting), never by sleeping. GUARD_MS only turns a hang into a failure. A deadlock would surface as PostgreSQL error 40P01.
|
| HOW THE OLD DEFECT IS REPRODUCED WITHOUT RACING A MICROSECOND WINDOW. A release takes its exclusive locks lowest key first. The test
| connection "releaser" does exactly that, by hand, in two steps (the state a real release passes through): it holds the LOWER class lock,
| and has not yet asked for the HIGHER one. A move is started. Under the old code a move out of the higher class took the higher lock first
| (granted), then waited for the lower one, and the releaser's next step (the higher lock) closed the cycle. With canonical order the move
| asks for the lower lock first, is granted nothing while it waits, and the releaser's second step is granted at once.
*/
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Pool, PoolClient } from "pg";
import { dbTestsEnabled, skipReason } from "../helpers/test-database";
import { EnrolmentRepositoryImpl } from "../../src/modules/enrolment/repositories/enrolment.repository.impl";
import { EnrolmentMapper } from "../../src/modules/enrolment/mappers/enrolment.mapper";
import { StudentRepositoryImpl } from "../../src/modules/students/repositories/student.repository.impl";
import { canonicalReportSourceKeys, compareReportSourceKeys, lockReportSourcesExclusive, lockReportSourcesShared, ReportSourceKey } from "../../src/infrastructure/database/report-source-lock";
import { addClass, db, generateCards, openObserver, releaseAll, seedSource, Source, wire } from "./source-fixture";

const GUARD_MS = 20_000;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function until(what: string, probe: () => Promise<boolean>): Promise<void> {
	const end = Date.now() + GUARD_MS;
	while (Date.now() < end) { if (await probe()) return; await sleep(20); }
	throw new Error(`timed out (possible deadlock): ${what}`);
}
const settled = <T>(p: Promise<T>) => p.then(v => ({ ok: true as const, v }), e => ({ ok: false as const, e }));
const isDeadlock = (e: any) => e?.code === "40P01" || /deadlock detected/i.test(String(e?.message ?? e?.meta?.message ?? e));

describe("report source lock: deterministic multi-class ordering (P5-01)", () => {
	it("canonical order is classId then termId, de-duplicated, whatever order the keys arrive in", () => {
		const k = (classId: string, termId: string): ReportSourceKey => ({ classId, termId });
		const want = [k("a", "t1"), k("a", "t2"), k("b", "t1")];
		assert.deepEqual(canonicalReportSourceKeys([k("b", "t1"), k("a", "t2"), k("a", "t1"), k("a", "t2")]), want);
		assert.deepEqual(canonicalReportSourceKeys([k("a", "t1"), k("b", "t1"), k("a", "t2")]), want);
		assert.deepEqual(canonicalReportSourceKeys([k("", "t1"), k("a", "")]), [], "an incomplete key is dropped");
		assert.equal(compareReportSourceKeys(k("B", "t"), k("a", "t")), -1, "code-unit order, not locale order");
	});
});

describe("report source lock: ordering against real PostgreSQL connections", { skip: dbTestsEnabled ? false : skipReason }, () => {
	let observer: Pool, S: Source, other: Awaited<ReturnType<typeof addClass>>, lo: string, hi: string;
	const held: PoolClient[] = [];

	const rows = async (classId: string, granted: boolean, mode: "ShareLock" | "ExclusiveLock") => (await observer.query(
		`SELECT count(*)::int AS n FROM pg_locks l, (SELECT hashtextextended('report-sources:' || $1::text || ':' || $2::text, 0) AS key) k
		  WHERE l.locktype = 'advisory' AND l.objsubid = 1 AND l.granted = $3::boolean AND l.mode = $4
		    AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
		    AND l.classid::bigint = ((k.key >> 32) & 4294967295) AND l.objid::bigint = (k.key & 4294967295)`, [classId, S.termId, granted, mode])).rows[0].n as number;
	const grantedAnything = async () => (await rows(lo, true, "ShareLock")) + (await rows(hi, true, "ShareLock"));
	const waitingFor = async (classId: string) => (await rows(classId, false, "ShareLock")) + (await rows(classId, false, "ExclusiveLock"));

	/** A test connection that behaves like the first steps of a release: it holds an exclusive source lock and keeps its transaction open. Independent of the production key helper. */
	async function releaser() {
		const c = await observer.connect(); held.push(c);
		await c.query("BEGIN");
		const take = (classId: string) => c.query(`SELECT pg_advisory_xact_lock(hashtextextended('report-sources:' || $1::text || ':' || $2::text, 0))`, [classId, S.termId]);
		return { take, commit: () => c.query("COMMIT") };
	}

	const enrolRepo = () => new EnrolmentRepositoryImpl({ enrolmentMapper: new EnrolmentMapper() } as any);
	const studentRepo = () => new StudentRepositoryImpl({ studentMapper: {} } as any);
	type Move = { name: string; run: (enrolmentId: string, from: string, to: string) => Promise<unknown> };
	const MOVES: Move[] = [
		{ name: "EnrolmentRepositoryImpl.update", run: (id, _from, to) => S.school.run(() => enrolRepo().transaction(tx => tx.update(id, { classId: to } as any))) },
		{ name: "StudentRepositoryImpl.moveEnrolment", run: (id, from, to) => S.school.run(() => studentRepo().transaction(tx => tx.moveEnrolment(id, from, to))) },
	];
	/** An active enrolment in `classId` (one of the three of that class). */
	const enrolmentIn = (classId: string, n: "a" | "b" | "c" = "a") => (classId === S.classId ? S.enrolments : other.enrolments)[n];
	const classOf = async (enrolmentId: string) => (await S.school.run(() => db().enrolment.findUniqueOrThrow({ where: { id: enrolmentId }, select: { classId: true } }))).classId as string;

	beforeEach(async () => {
		observer = openObserver();
		S = await seedSource({ englishSheet: "approved" });
		other = await addClass(S, "JSS 2", "00000000-0000-4000-8000-0000000000c3");
		[lo, hi] = [S.classId, other.classId].sort();
	});
	afterEach(async () => {
		for (const c of held.splice(0)) { await c.query("ROLLBACK").catch(() => undefined); c.release(); }
		await S?.school.drop().catch(() => undefined);
		await observer.end();
	});

	for (const move of MOVES) for (const dir of ["hi->lo", "lo->hi"] as const) {
		it(`${move.name}, ${dir}: a release holding the lower class lock cannot be deadlocked by the move; the move waits holding nothing`, async () => {
			const [f, t] = dir === "hi->lo" ? [hi, lo] : [lo, hi];
			const enrolmentId = enrolmentIn(f);
			const rel = await releaser();
			await rel.take(lo);                                                                          // the release has the lower key and is about to ask for the higher one
			const moving = settled(move.run(enrolmentId, f, t));
			await until("the move waits for the lower class lock", async () => (await waitingFor(lo)) >= 1);
			assert.equal(await grantedAnything(), 0, "while it waits the move holds NO source lock (it did not take the higher key first)");
			await rel.take(hi);                                                                          // the release's next step is granted at once: no cycle
			assert.equal(await rows(hi, true, "ExclusiveLock"), 1, "the release now holds both exclusive locks");
			assert.equal(await classOf(enrolmentId), f, "the move has not happened yet");
			await rel.commit();
			const r = await moving;
			assert.ok(r.ok, `the move completes after the release commits: ${r.ok ? "" : r.e}`);
			assert.equal(await classOf(enrolmentId), t, "and the student is now in the destination class");
			assert.equal(await grantedAnything(), 0, "no lock is left behind");
		});
	}

	it("two multi-key shared acquisitions given in OPPOSITE input orders both wait on the same (lowest) key and hold nothing while waiting", async () => {
		const rel = await releaser();
		await rel.take(lo);
		const run = (keys: ReportSourceKey[]) => S.school.run(() => db().$transaction(async (tx: any) => { await lockReportSourcesShared(tx, keys); return "locked"; }));
		const ab = settled(run([{ classId: lo, termId: S.termId }, { classId: hi, termId: S.termId }]));
		const ba = settled(run([{ classId: hi, termId: S.termId }, { classId: lo, termId: S.termId }]));
		await until("both wait on the lower key", async () => (await rows(lo, false, "ShareLock")) === 2);
		assert.equal(await grantedAnything(), 0, "neither took the higher key first, whatever order it was given");
		assert.equal(await rows(hi, false, "ShareLock"), 0, "nobody is waiting on the higher key");
		await rel.take(hi); await rel.commit();
		const [x, y] = await Promise.all([ab, ba]);
		assert.ok(x.ok && y.ok, "both complete, neither deadlocks");
	});

	it("two multi-key EXCLUSIVE acquisitions in opposite input orders serialize on the lowest key: the second never holds the higher one while waiting", async () => {
		const first = await observer.connect(); held.push(first);
		await first.query("BEGIN");
		const take = (db_: any, keys: ReportSourceKey[]) => lockReportSourcesExclusive(db_, keys);
		const adapter = (c: PoolClient) => ({ $executeRaw: async (q: any) => { await c.query(q.text, q.values); return 0; }, $queryRaw: async () => [] }) as any;
		await take(adapter(first), [{ classId: hi, termId: S.termId }, { classId: lo, termId: S.termId }]);
		assert.equal(await rows(lo, true, "ExclusiveLock"), 1); assert.equal(await rows(hi, true, "ExclusiveLock"), 1);
		const second = await observer.connect(); held.push(second);
		await second.query("BEGIN");
		const pending = settled(take(adapter(second), [{ classId: lo, termId: S.termId }, { classId: hi, termId: S.termId }]));
		await until("the second waits on the lowest key", async () => (await rows(lo, false, "ExclusiveLock")) === 1);
		assert.equal(await rows(hi, false, "ExclusiveLock"), 0, "it did not reach for the higher key");
		await first.query("COMMIT");
		const r = await pending; assert.ok(r.ok, String(!r.ok && (r as any).e));
		assert.equal(await rows(lo, true, "ExclusiveLock"), 1); assert.equal(await rows(hi, true, "ExclusiveLock"), 1);
		await second.query("COMMIT");
	});

	it("a move whose release already holds BOTH class locks waits, and proceeds after the release commits", async () => {
		const rel = await releaser();
		await rel.take(lo); await rel.take(hi);
		const enrolmentId = enrolmentIn(hi);
		const moving = settled(MOVES[0].run(enrolmentId, hi, lo));
		await until("the move waits behind the release", async () => (await waitingFor(lo)) >= 1);
		assert.equal(await classOf(enrolmentId), hi);
		await rel.commit();
		assert.ok((await moving).ok);
		assert.equal(await classOf(enrolmentId), lo);
	});

	/* ── the production release over TWO classes, racing production moves ── */
	for (const move of MOVES) for (const dir of ["hi->lo", "lo->hi"] as const) {
		it(`PRODUCTION multi-class release races ${move.name} ${dir}: no deadlock, and the outcome is serialized (all released, or all refused as stale)`, async () => {
			const [f, t] = dir === "hi->lo" ? [hi, lo] : [lo, hi];
			const w = wire();
			const idsA = await generateCards(S, w, S.classId), idsB = await generateCards(S, w, other.classId);
			const ids = [...idsA, ...idsB]; assert.equal(ids.length, 6);
			const enrolmentId = enrolmentIn(f);
			const [rel, mv] = await Promise.all([settled(releaseAll(S, wire(), ids)), settled(move.run(enrolmentId, f, t))]);
			for (const x of [rel, mv]) if (!x.ok) assert.ok(!isDeadlock(x.e), `deadlock: ${(x.e as any)?.message}`);
			assert.ok(rel.ok, `the release finishes: ${rel.ok ? "" : (rel.e as any)?.message}`);
			assert.ok(mv.ok, `the move finishes: ${mv.ok ? "" : (mv.e as any)?.message}`);
			const outcomes = (rel as any).v.outcomes as Array<{ ok: boolean; reason?: string }>;
			const okCount = outcomes.filter(o => o.ok).length;
			assert.ok(okCount === 0 || okCount === ids.length, `the move changes both class lists, so the cards of both classes are released together or refused together: ${JSON.stringify(outcomes)}`);
			if (okCount === 0) assert.ok(outcomes.every(o => o.reason === "stale"), JSON.stringify(outcomes));
			assert.equal(await classOf(enrolmentId), t);
			assert.equal(await grantedAnything(), 0);
		});
	}
});
