/*
| R2.2 piece 5 review finding P5-02: ONE acquisition order across ROW locks and ADVISORY locks.
|
| The order every enrolment writer follows: (1) enrolment row(s) FOR UPDATE, sorted by id, (2) the complete shared source key set in canonical
| order, (3) class rows, seat counts and writes. A writer therefore never waits for an enrolment row while holding a source lock, so no wait cycle
| can pass through a row lock and a release's exclusive key.
|
| Real PostgreSQL, independent connections. Order comes from what pg_locks and pg_stat_activity show, never from sleeping; GUARD_MS only turns a hang
| into a failure and a deadlock (PostgreSQL error 40P01) is a failure of the test.
|
| TWO KINDS OF TEST, kept apart:
|   PRODUCTION PATHS  the real UpdateEnrolmentUseCase, StudentRepositoryImpl.moveEnrolment, EnrolmentRepositoryImpl transactions, the real
|                     PromoteStudentsUseCase and the real release. The only hand-driven connection is a plain holder of one advisory key, used to
|                     keep the release in the middle of its acquisition (it holds the lower key and waits for the higher one).
|   PROTOCOL / HAZARD a hand-driven connection that follows the FORBIDDEN order, to show that order really deadlocks (so the rule has a reason),
|                     and the lock-order object refusing the forbidden order.
*/
import { describe, it, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Pool, PoolClient } from "pg";
import { dbTestsEnabled, skipReason } from "../helpers/test-database";
import { EnrolmentRepositoryImpl } from "../../src/modules/enrolment/repositories/enrolment.repository.impl";
import { EnrolmentMapper } from "../../src/modules/enrolment/mappers/enrolment.mapper";
import { StudentRepositoryImpl } from "../../src/modules/students/repositories/student.repository.impl";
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
const gate = () => { let open!: () => void; const opened = new Promise<void>(r => { open = r; }); return { opened, open }; };
const codeOf = (r: { ok: boolean; e?: any }) => (r.ok ? null : (r.e?.code ?? r.e?.meta?.code ?? String(r.e?.message)));

describe("report source lock: one order across enrolment row locks and advisory locks (P5-02)", { skip: dbTestsEnabled ? false : skipReason }, () => {
	let observer: Pool, S: Source, other: Awaited<ReturnType<typeof addClass>>, lo: string, hi: string, fx: any;
	const held: PoolClient[] = [];

	const lockRows = async (classId: string, granted: boolean, mode: "ShareLock" | "ExclusiveLock") => (await observer.query(
		`SELECT count(*)::int AS n FROM pg_locks l, (SELECT hashtextextended('report-sources:' || $1::text || ':' || $2::text, 0) AS key) k
		  WHERE l.locktype = 'advisory' AND l.objsubid = 1 AND l.granted = $3::boolean AND l.mode = $4
		    AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
		    AND l.classid::bigint = ((k.key >> 32) & 4294967295) AND l.objid::bigint = (k.key & 4294967295)`, [classId, S.termId, granted, mode])).rows[0].n as number;
	const waitingFor = async (classId: string) => (await lockRows(classId, false, "ShareLock")) + (await lockRows(classId, false, "ExclusiveLock"));
	/** Backends in this database that are waiting for a ROW (tuple or the row holder's transaction). */
	const waitingOnRow = async () => (await observer.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event IN ('transactionid', 'tuple')`)).rows[0].n as number;
	/** THE INVARIANT: backends waiting for a row while holding any report-source advisory lock. Must always be 0. */
	const rowWaitersHoldingSource = async () => (await observer.query(
		`SELECT count(*)::int AS n FROM pg_stat_activity a WHERE a.datname = current_database() AND a.wait_event_type = 'Lock' AND a.wait_event IN ('transactionid', 'tuple')
		   AND EXISTS (SELECT 1 FROM pg_locks l WHERE l.pid = a.pid AND l.locktype = 'advisory' AND l.granted)`)).rows[0].n as number;
	const noPartialHolders = async (when: string) => assert.equal(await rowWaitersHoldingSource(), 0, `${when}: no transaction waits for an enrolment row while holding a source lock`);

	/** A plain connection holding ONE shared source key (an unrelated in-flight writer that waits for nothing). It keeps the release mid-acquisition. */
	async function holdShared(classId: string) {
		const c = await observer.connect(); held.push(c);
		await c.query("BEGIN");
		await c.query(`SELECT pg_advisory_xact_lock_shared(hashtextextended('report-sources:' || $1::text || ':' || $2::text, 0))`, [classId, S.termId]);
		return { commit: () => c.query("COMMIT") };
	}
	/** Starts the PRODUCTION release over both classes and waits until it holds the LOWER key and is waiting for the HIGHER one. */
	async function releaseHoldingLowerWaitingForHigher() {
		const w = wire(); const ids = [...await generateCards(S, w, S.classId), ...await generateCards(S, w, other.classId)];
		const holder = await holdShared(hi);
		const release = settled(releaseAll(S, wire(), ids));
		await until("the release holds the lower key and waits for the higher one", async () => (await lockRows(lo, true, "ExclusiveLock")) === 1 && (await lockRows(hi, false, "ExclusiveLock")) === 1);
		return { release, holder, ids };
	}

	const enrolRepo = () => new EnrolmentRepositoryImpl({ enrolmentMapper: new EnrolmentMapper() } as any);
	const studentRepo = () => new StudentRepositoryImpl({ studentMapper: {} } as any);
	const enrolmentIn = (classId: string, n: "a" | "b" | "c" = "a") => (classId === S.classId ? S.enrolments : other.enrolments)[n];
	const classOf = async (id: string) => (await S.school.run(() => db().enrolment.findUniqueOrThrow({ where: { id }, select: { classId: true } }))).classId as string;
	const statusOf = async (id: string) => (await S.school.run(() => db().enrolment.findUniqueOrThrow({ where: { id }, select: { status: true } }))).status as string;
	const updateUseCase = (deps = fx.buildDeps()) => { const { UpdateEnrolmentUseCase } = require("../../src/modules/enrolment/usecases/update-enrolment.usecase"); return new UpdateEnrolmentUseCase(deps); };
	const viaUseCase = (id: string, classId: string, deps?: any) => S.school.run(() => updateUseCase(deps).execute(S.school.schoolId, id, { classId }, fx.actor));
	const viaStudentMove = (id: string, from: string, to: string) => S.school.run(() => studentRepo().transaction(tx => tx.moveEnrolment(id, from, to)));

	beforeEach(async () => {
		observer = openObserver(); fx = await import("../graduation/fixtures");
		S = await seedSource({ englishSheet: "approved" });
		other = await addClass(S, "JSS 2", "00000000-0000-4000-8000-0000000000c3");
		[lo, hi] = [S.classId, other.classId].sort();
	});
	afterEach(async () => {
		for (const c of held.splice(0)) { await c.query("ROLLBACK").catch(() => undefined); c.release(); }
		await S?.school.drop().catch(() => undefined);
		await observer.end();
	});
	after(async () => { const { redisConnection } = await import("../../src/infrastructure/jobs/connection"); redisConnection.disconnect(); });

	/* ─────────────── PRODUCTION PATHS ─────────────── */

	it("THE THREE-TRANSACTION CYCLE (production paths): release holds the lower key and waits for the higher; a writer holds the row and waits for the lower key; a second writer, with a stale pre-read, waits for the row HOLDING NOTHING. All complete in the serialized order; no 40P01", async () => {
		const E = enrolmentIn(hi);
		const { release, holder } = await releaseHoldingLowerWaitingForHigher();
		const w2Go = gate();
		const w2 = settled(S.school.run(() => enrolRepo().transaction(async tx => { await tx.lockEnrolment(E, lo); await w2Go.opened; return tx.update(E, { classId: lo } as any); })));
		await until("writer 2 holds the enrolment row and waits for the lower key", async () => (await waitingFor(lo)) >= 1);
		const w1 = settled(viaUseCase(E, lo));                                                              // pre-reads E (still in hi), then tries the transaction
		await until("writer 1 waits for the enrolment row", async () => (await waitingOnRow()) >= 1);
		await noPartialHolders("while all three are blocked");
		assert.equal(await lockRows(hi, true, "ShareLock"), 1, "the only shared lock on the higher key is the plain holder's: writer 1 took none of it (the old order took it BEFORE the row)");
		assert.equal(await lockRows(lo, true, "ShareLock"), 0);
		await holder.commit();                                                                              // the release gets the higher key, finishes
		const r = await release;
		assert.ok(r.ok, `the release finishes: ${r.ok ? "" : (r.e as any)?.message}`);
		w2Go.open();
		const [x, y] = await Promise.all([w2, w1]);
		for (const z of [x, y, r]) if (!z.ok) assert.ok(!isDeadlock(z.e), `deadlock: ${(z.e as any)?.message}`);
		assert.ok(x.ok, `writer 2 (row first) completes: ${x.ok ? "" : (x.e as any)?.message}`);
		assert.equal(codeOf(y as any), "ENROLMENT_CHANGED", "writer 1 pre-read a class the row no longer has: it is refused as a conflict, not applied on stale data");
		assert.equal(await classOf(E), lo);
		assert.equal(await lockRows(lo, true, "ExclusiveLock") + await lockRows(hi, true, "ExclusiveLock"), 0, "the release's locks are gone");
	});

	it("a pre-read that is stale BEFORE the transaction starts (the row moved in between) is refused as ENROLMENT_CHANGED after the row is locked", async () => {
		const E = enrolmentIn(hi);
		const goTx = gate();
		const repo = enrolRepo();
		const deps = fx.buildDeps();
		const preRead = gate();
		deps.enrolmentRepository = new Proxy(repo, { get: (t: any, k) => k === "transaction" ? (w: any) => goTx.opened.then(() => t.transaction(w)) : k === "findById" ? async (...a: unknown[]) => { const v = await t.findById(...a); preRead.open(); return v; } : (typeof t[k] === "function" ? t[k].bind(t) : t[k]) });
		const stale = settled(viaUseCase(E, lo, deps));                                                      // reads E in hi, then waits (the gate) before opening its transaction
		await preRead.opened;                                                                                // the pre-read has happened: it says hi
		await viaStudentMove(E, hi, lo);                                                                     // somebody else moves it first
		goTx.open();
		const r = await stale;
		assert.equal(codeOf(r as any), "ENROLMENT_CHANGED"); assert.equal(await classOf(E), lo);
		assert.equal(await rowWaitersHoldingSource(), 0);
	});

	for (const order of ["update-first", "move-first"] as const) {
		it(`UpdateEnrolmentUseCase and StudentRepositoryImpl.moveEnrolment on the SAME enrolment while a multi-class release acquires its keys (${order}): neither holds a source lock while it waits; exactly one move wins; no 40P01`, async () => {
			const E = enrolmentIn(hi);
			const { release, holder } = await releaseHoldingLowerWaitingForHigher();
			const update = () => settled(viaUseCase(E, lo)), move = () => settled(viaStudentMove(E, hi, lo));
			const first = order === "update-first" ? update() : move();
			await until("the first writer holds the row and waits for the lower key", async () => (await waitingFor(lo)) >= 1);
			const second = order === "update-first" ? move() : update();
			await until("the second writer waits for the row", async () => (await waitingOnRow()) >= 1);
			await noPartialHolders(order);
			assert.equal(await lockRows(lo, true, "ShareLock"), 0); assert.equal(await lockRows(hi, true, "ShareLock"), 1, "only the plain holder");
			await holder.commit();
			const [r, a, b] = await Promise.all([release, first, second]);
			for (const z of [r, a, b]) if (!z.ok && !(z.e as any)?.code) assert.ok(!isDeadlock(z.e), `deadlock: ${(z.e as any)?.message}`);
			assert.ok(r.ok, `the release finishes: ${r.ok ? "" : (r.e as any)?.message}`);
			const outcome = (z: typeof a, kind: "update" | "move") => kind === "move" ? (z.ok && (z as any).v === true ? "moved" : "lost") : (z.ok ? "moved" : "lost");
			const [u, m] = order === "update-first" ? [outcome(a, "update"), outcome(b, "move")] : [outcome(b, "update"), outcome(a, "move")];
			assert.deepEqual([u, m].sort(), ["lost", "moved"], `exactly one of them moves the student: update=${u} move=${m}`);
			const loser = order === "update-first" ? b : a;
			if (!loser.ok) assert.equal(codeOf(loser as any), "ENROLMENT_CHANGED");
			assert.equal(await classOf(E), lo);
		});
	}

	for (const order of ["promotion-first", "move-first"] as const) {
		it(`a PROMOTION (real PromoteStudentsUseCase) racing an enrolment move on a row in the same term (${order}): rows first, no partial source lock while waiting, no 40P01`, async () => {
			const E = enrolmentIn(hi);
			const term2 = await S.school.run(async () => {
				const d = db(); const t = await d.term.findUniqueOrThrow({ where: { id: S.termId } });
				const t2 = await d.term.create({ data: { sessionId: t.sessionId, name: "second", startDate: new Date("2027-01-10"), endDate: new Date("2027-04-10") } });
				await d.classProgression.create({ data: { fromClassId: S.classId, toClassId: other.classId } });
				await d.classProgression.create({ data: { fromClassId: other.classId, toClassId: null } });
				return t2.id as string;
			});
			const { PromoteStudentsUseCase } = require("../../src/modules/enrolment/usecases/promotion.usecases");
			const deps = fx.buildDeps();
			const promote = () => settled(S.school.run(() => new PromoteStudentsUseCase(deps).execute(S.school.schoolId, { currentTermId: S.termId, newTermId: term2, overrides: [] }, fx.actor)));
			const move = () => settled(viaUseCase(E, lo));
			const { release, holder } = await releaseHoldingLowerWaitingForHigher();
			const first = order === "promotion-first" ? promote() : move();
			await until("the first transaction holds its rows and waits for a key", async () => (await waitingFor(lo)) >= 1 || (await waitingFor(hi)) >= 1);
			const second = order === "promotion-first" ? move() : promote();
			await until("the second transaction waits for a row", async () => (await waitingOnRow()) >= 1);
			await noPartialHolders(order);
			await holder.commit();
			const [r, a, b] = await Promise.all([release, first, second]);
			for (const z of [r, a, b]) if (!z.ok && !(z.e as any)?.code) assert.ok(!isDeadlock(z.e), `deadlock: ${(z.e as any)?.message}`);
			const [p, mv] = order === "promotion-first" ? [a, b] : [b, a];
			assert.ok(p.ok, `the promotion completes: ${p.ok ? "" : (p.e as any)?.message}`);
			if (!mv.ok) assert.equal(codeOf(mv as any), "ENROLMENT_CHANGED", "a move that lost the race to the promotion is a conflict");
			assert.equal(await statusOf(E), "completed", "the promotion closed the old-term enrolment");
			assert.equal(await rowWaitersHoldingSource(), 0);
		});
	}

	/* ─────────────── PROTOCOL / HAZARD ─────────────── */

	it("PROTOCOL: the lock-order object refuses an enrolment row lock after a source lock, and update() without a prior lock locks the row FIRST", async () => {
		const E = enrolmentIn(hi);
		await assert.rejects(S.school.run(() => enrolRepo().transaction(async tx => { await tx.lockAndCount(lo, S.termId); await tx.lockEnrolment(E, lo); })), /P5-02/);
		await assert.rejects(S.school.run(() => enrolRepo().transaction(async tx => { await tx.lockAndCount(lo, S.termId); await tx.update(E, { status: "withdrawn" } as any); })), /P5-02/);
		await assert.rejects(S.school.run(() => enrolRepo().transaction(async tx => { await tx.lockEnrolment(E); await tx.update(E, { classId: lo } as any); })), /P5-02/, "a destination that was not in the first lock set is refused");
		await S.school.run(() => enrolRepo().transaction(async tx => { await tx.update(E, { status: "withdrawn" } as any); }));
		assert.equal(await statusOf(E), "withdrawn");
		assert.equal(await rowWaitersHoldingSource(), 0);
	});

	it("HAZARD (not a production path): a writer that takes a source key BEFORE the enrolment row really does deadlock with a row-first writer and a release; PostgreSQL ends the cycle with 40P01. This is why the order is a rule", async () => {
		const E = enrolmentIn(hi);
		const w = wire(); const ids = [...await generateCards(S, w, S.classId), ...await generateCards(S, w, other.classId)];
		// the FORBIDDEN order, by hand. It must hold the higher key BEFORE the release queues for it (a later shared request would queue behind the release)
		const legacy = await observer.connect(); held.push(legacy);
		await legacy.query("BEGIN"); await legacy.query(`SET search_path TO "${S.school.schemaName}"`);
		await legacy.query(`SELECT pg_advisory_xact_lock_shared(hashtextextended('report-sources:' || $1::text || ':' || $2::text, 0))`, [hi, S.termId]);
		const release = settled(releaseAll(S, wire(), ids));
		await until("the release holds the lower key and waits for the higher one (held by the legacy writer)", async () => (await lockRows(lo, true, "ExclusiveLock")) === 1 && (await lockRows(hi, false, "ExclusiveLock")) === 1);
		const w2Go = gate();
		const w2 = settled(S.school.run(() => enrolRepo().transaction(async tx => { await tx.lockEnrolment(E, lo); await w2Go.opened; })));
		await until("the row-first writer holds the row and waits for the lower key", async () => (await waitingFor(lo)) >= 1);
		w2Go.open();                                                                                         // whoever survives may finish
		const legacyRow = settled(legacy.query(`SELECT id FROM "Enrolment" WHERE id = $1 FOR UPDATE`, [E]).then(async r => { await legacy.query("COMMIT"); return r; }));   // ... and now the row: the cycle closes
		const outcomes = await Promise.race([Promise.all([release, w2, legacyRow]), sleep(GUARD_MS).then(() => null)]);
		assert.ok(outcomes, "PostgreSQL broke the cycle instead of hanging");
		const errors = outcomes!.filter(z => !z.ok).map(z => (z as any).e);
		assert.ok(errors.some(isDeadlock), `the forbidden order produced a deadlock (40P01): ${errors.map(e => e?.message).join(" | ")}`);
	});
});
