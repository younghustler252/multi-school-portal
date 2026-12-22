/* R3.2 Part 2 (Issue #151, REM-053): the per-account read/write lock proved on REAL PostgreSQL with INDEPENDENT CONNECTIONS and the real Express app. No lock fake, no source assertions.

   Technique (no sleeps, no timing luck): a side connection holds a SHARE lock on one tenant table, so a request stops at its write to that table while already holding every lock it took
   before it; the competing request is then fired and observed QUEUED (pg_stat_activity: waiting on the account's row lock) before the first is released. Results are checked on the
   HTTP responses AND on the committed rows.

   Sign-off / reopen (exclusive, FOR NO KEY UPDATE) against every mutation (shared, FOR SHARE), both orders:
     - sign-off first: the late mutation waits, then is refused RECONCILIATION_LOCKED and changes nothing;
     - mutation first: sign-off waits, then decides on the COMMITTED state (so it can refuse, or succeed, exactly as the final data demands), never on a stale read.
   Plus: duplicate sign-offs, reopen versus a mutation, simultaneous claims of one bank line / one journal line (loser rolls back completely), duplicate imports and duplicate entries, and a
   statement delete racing a match. Runs only with TEST_DATABASE_URL (CI fails instead of skipping). */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import { dbTestsEnabled, skipReason } from "../helpers/test-database";
import { reconWorld, Recon, d } from "../helpers/bank-recon-fixture";

if (process.env.CI && !dbTestsEnabled) throw new Error("CI must provide TEST_DATABASE_URL: the bank reconciliation concurrency tests must not be skipped there");

describe("bank reconciliation locking and claims on PostgreSQL (REM-053)", { skip: dbTestsEnabled ? false : skipReason }, () => {
    let r: Recon;
    before(async () => { r = await reconWorld(); });
    after(async () => { await r.w.cleanup(); });

    const waitingOn = async (observer: Pool, pattern: string) => (await observer.query(`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE $1`, [pattern])).rows.length > 0;

    /** One account, March of last year, a signed-off-able month; `kind` adds what that scenario needs. */
    interface Scene { account: string; periodId: string; mutate: () => Promise<any>; blockTable: string }
    async function scene(kind: "import" | "match" | "unmatch" | "clear" | "entry" | "delete"): Promise<Scene & { expectAfter: { ok: boolean; code?: string } }> {
        const m = await r.readyMonth({ month: 3 });
        const base = { account: m.account, periodId: m.periodId };
        const mustBeReady = async (ready: boolean) => assert.equal(r.j(r.ok(await r.summary(m.account, m.periodId))).canComplete, ready, `${kind}: the month is ${ready ? "" : "not "}ready before the race`);
        switch (kind) {
            case "import": await mustBeReady(true);
                return { ...base, blockTable: "BankStatement", mutate: () => r.importCsv(m.account, [{ date: d(3, 12), desc: "Late arrival", amount: "50.00", bal: "1050.00" }]), expectAfter: { ok: false, code: "UNMATCHED_BANK_LINES" } };
            case "unmatch": await mustBeReady(true);
                return { ...base, blockTable: "BankMatchGroup", mutate: () => r.req("DELETE", `/matches/${m.matchId}`, r.P.admin), expectAfter: { ok: false, code: "UNMATCHED_BANK_LINES" } };
            case "match": {                                    // a deposit in transit (March book entry) that an APRIL bank line will settle: matching it would leave the March position wrong
                const j2 = await r.book(m.account, d(3, 28), 20_000n, "Deposit in transit");
                r.ok(await r.importCsv(m.account, [{ date: d(4, 2), desc: "Deposit in transit", amount: "200.00", bal: "1200.00" }]));
                const b2 = (await r.bankLines(m.account, "unmatched"))[0]; await mustBeReady(true);
                return { ...base, blockTable: "BankMatchGroup", mutate: () => r.match(m.account, [b2.id], [j2.lineId]), expectAfter: { ok: false, code: "RECONCILIATION_DIFFERENCE" } };
            }
            case "clear": {                                    // a cheque in transit: outstanding on the book side, legitimately
                const j0 = await r.book(m.account, d(3, 29), -30_000n, "Cheque 101"); await mustBeReady(true);
                return { ...base, blockTable: "BankMatchGroup", mutate: () => r.req("POST", "/book-lines/clear", r.P.admin, { ledgerAccountId: m.account, journalLineIds: [j0.lineId], reason: "Cheque cleared before the statement" }), expectAfter: { ok: false, code: "RECONCILIATION_DIFFERENCE" } };
            }
            case "entry": {                                    // a bank charge on the statement that the books do not have yet
                r.ok(await r.importCsv(m.account, [{ date: d(3, 15), desc: "SMS alert charge", amount: "-50.00", bal: "950.00" }]));
                const fee = (await r.bankLines(m.account, "unmatched"))[0]; await mustBeReady(false);
                return { ...base, blockTable: "JournalEntry", mutate: () => r.req("POST", `/bank-lines/${fee.id}/entry`, r.P.admin, { counterAccountId: r.w.accounts.generalLiability, description: "SMS charge" }), expectAfter: { ok: true } };
            }
            case "delete": {                                   // a second statement holding an unmatched March line, which blocks the sign-off until it is deleted
                const s2 = r.j(r.ok(await r.importCsv(m.account, [{ date: d(3, 12), desc: "Wrong file", amount: "50.00" }], { withBalance: false })));
                await mustBeReady(false);
                return { ...base, blockTable: "BankStatement", mutate: () => r.req("DELETE", `/statements/${s2.statement.id}`, r.P.admin), expectAfter: { ok: true } };
            }
        }
    }

    describe("sign-off first: a mutation that arrives while the sign-off is in progress waits, then is refused and changes nothing", () => {
        for (const kind of ["import", "match", "unmatch", "clear"] as const) {
            it(`${kind}: waits on the account lock, then 409 RECONCILIATION_LOCKED; the committed rows are exactly what the sign-off saw`, async () => {
                const s = await scene(kind); const before = await r.counts(s.account);
                const res = await r.race({ blockTable: "BankReconciliation", secondWaitsFor: "FOR SHARE", first: () => r.complete(s.account, s.periodId), second: s.mutate });
                assert.equal(res.first.status, 201, res.first.raw.slice(0, 300));
                assert.deepEqual([res.second.status, r.code(res.second)], [409, "RECONCILIATION_LOCKED"], res.second.raw.slice(0, 300));
                assert.deepEqual(await r.counts(s.account), { ...before, reconciliations: 1 });
            });
        }
    });

    describe("mutation first: a sign-off that arrives while the mutation is in progress waits and decides on the committed result", () => {
        for (const kind of ["import", "match", "unmatch", "clear", "entry", "delete"] as const) {
            it(`${kind}: the sign-off waits for the mutation, then ${kind === "entry" || kind === "delete" ? "succeeds on the final data" : "is refused because of it"}`, async () => {
                const s = await scene(kind);
                const res = await r.race({ blockTable: s.blockTable, secondWaitsFor: "FOR NO KEY UPDATE", first: s.mutate, second: () => r.complete(s.account, s.periodId) });
                assert.ok(res.first.status >= 200 && res.first.status < 300, `the mutation itself succeeds: ${res.first.status} ${res.first.raw.slice(0, 200)}`);
                if (s.expectAfter.ok) { assert.equal(res.second.status, 201, res.second.raw.slice(0, 300)); assert.equal((await r.reconciliations(s.account)).length, 1); }
                else { assert.equal(r.code(res.second), s.expectAfter.code, res.second.raw.slice(0, 300)); assert.ok(res.second.status === 409 || res.second.status === 400); assert.equal((await r.reconciliations(s.account)).length, 0, "nothing was signed off on stale data"); }
            });
        }
    });

    describe("sign-off and reopen against each other", () => {
        it("two simultaneous sign-offs of the same month: exactly one succeeds, the other is ALREADY_RECONCILED, one row exists", async () => {
            const m = await r.readyMonth({ month: 3 });
            const res = await r.race({ blockTable: "BankReconciliation", secondWaitsFor: "FOR NO KEY UPDATE", first: () => r.complete(m.account, m.periodId), second: () => r.complete(m.account, m.periodId) });
            assert.equal(res.first.status, 201); assert.deepEqual([res.second.status, r.code(res.second)], [409, "ALREADY_RECONCILED"]); assert.equal((await r.reconciliations(m.account)).length, 1);
        });

        it("a change that arrives while a reopen is still uncommitted is refused as locked (the month is still signed off); once the reopen commits the same change succeeds", async () => {
            const m = await r.readyMonth({ month: 3 }); const done = r.j(r.ok(await r.complete(m.account, m.periodId)));
            let reopenP!: Promise<any>, during!: any;
            await r.whileWritesBlocked("BankReconciliation", async (_observer, blocked, release) => {
                reopenP = r.reopen(done.id); await r.until("the reopen to stop at its delete", blocked);
                during = await r.req("DELETE", `/matches/${m.matchId}`, r.P.admin);
                await release();
            });
            assert.deepEqual([during.status, r.code(during)], [409, "RECONCILIATION_LOCKED"]); assert.equal((await reopenP).status, 200);
            assert.equal((await r.counts(m.account)).groups, 1, "the refused change did not happen");
            r.ok(await r.req("DELETE", `/matches/${m.matchId}`, r.P.admin)); assert.deepEqual(await r.counts(m.account), { statements: 1, lines: 1, groups: 0, journalClaims: 0, reconciliations: 0 });
        });

        it("two simultaneous reopens of the same sign-off: one reopens it, the other is told it no longer exists (404), and only one audit entry is written", async () => {
            const a = await r.readyMonth({ month: 3 }), first = r.j(r.ok(await r.complete(a.account, a.periodId)));
            const res = await r.race({ blockTable: "BankReconciliation", secondWaitsFor: "FOR NO KEY UPDATE", first: () => r.reopen(first.id), second: () => r.reopen(first.id) });
            assert.equal(res.first.status, 200); assert.equal(res.second.status, 404, res.second.raw.slice(0, 160)); assert.equal((await r.reconciliations(a.account)).length, 0);
            assert.equal((await r.prisma.auditLog.findMany({ where: { action: "finance.bank_reconciliation.reopened", entityId: first.id } })).length, 1, "reopened once, audited once");
        });
    });

    describe("simultaneous claims: one winner, the loser rolls back completely", () => {
        /** Both requests stop at the same table; once both are queued they are released together and race for the claim. */
        async function bothAtOnce(table: string, one: () => Promise<any>, two: () => Promise<any>) {
            let p1!: Promise<any>, p2!: Promise<any>;
            await r.whileWritesBlocked(table, async (observer, _blocked, release) => {
                p1 = one(); p2 = two();
                await r.until("both requests to be stuck", async () => (await observer.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()`)).rows[0].n >= 2);
                await release();
            });
            return [await p1, await p2];
        }

        it("the same bank line matched to two different journal lines at once: one match, one clean refusal, one group, the loser's bank-line update is rolled back", async () => {
            const a = await r.newAccount(); const ja = await r.book(a, d(3, 5), 10_000n, "One"), jb = await r.book(a, d(3, 5), 10_000n, "Two");
            r.ok(await r.importCsv(a, [{ date: d(3, 5), desc: "Deposit", amount: "100.00" }], { withBalance: false })); const [line] = await r.bankLines(a);
            const out = await bothAtOnce("BankMatchGroup", () => r.match(a, [line.id], [ja.lineId]), () => r.match(a, [line.id], [jb.lineId]));
            const wins = out.filter(x => x.status === 201), losses = out.filter(x => x.status !== 201); assert.equal(wins.length, 1, JSON.stringify(out.map(o => o.status))); assert.equal(losses.length, 1);
            assert.equal(losses[0].status, 409); assert.ok(["MATCH_CHANGED", "BANK_LINE_ALREADY_MATCHED", "BOOK_LINE_ALREADY_MATCHED"].includes(r.code(losses[0])), r.code(losses[0]));
            const c = await r.counts(a); assert.deepEqual([c.groups, c.journalClaims], [1, 1], "no half-made group or claim is left by the loser");
            assert.equal((await r.bankLines(a, "matched")).length, 1);
        });

        it("two different bank lines matched to the SAME journal line at once: one match; the loser's already-claimed bank line is rolled back and stays unmatched", async () => {
            const a = await r.newAccount(); const j = await r.book(a, d(3, 5), 10_000n, "Shared");
            r.ok(await r.importCsv(a, [{ date: d(3, 5), desc: "Dep A", amount: "100.00" }, { date: d(3, 6), desc: "Dep B", amount: "100.00" }], { withBalance: false })); const lines = await r.bankLines(a);
            const out = await bothAtOnce("BankMatchGroup", () => r.match(a, [lines[0].id], [j.lineId]), () => r.match(a, [lines[1].id], [j.lineId]));
            assert.deepEqual(out.map(x => x.status).sort(), [201, 409]); const c = await r.counts(a); assert.deepEqual([c.groups, c.journalClaims], [1, 1]);
            assert.equal((await r.bankLines(a, "matched")).length, 1, "exactly one bank line ended up claimed"); assert.equal((await r.bankLines(a, "unmatched")).length, 1, "the loser's bank line was released");
        });

        it("the same file uploaded twice at once: one statement, one set of lines, the other request is STATEMENT_ALREADY_IMPORTED (never a 500)", async () => {
            const a = await r.newAccount(); const rows = [{ date: d(3, 5), desc: "Fee", amount: "10.00" }];
            const out = await bothAtOnce("BankStatement", () => r.importCsv(a, rows, { withBalance: false }), () => r.importCsv(a, rows, { withBalance: false }));
            assert.deepEqual(out.map(x => x.status).sort(), [201, 409]); assert.equal(r.code(out.find(x => x.status === 409)), "STATEMENT_ALREADY_IMPORTED");
            assert.deepEqual(await r.counts(a), { statements: 1, lines: 1, groups: 0, journalClaims: 0, reconciliations: 0 });
        });

        it("the same bank line turned into a ledger entry twice at once: exactly one journal and one match; the other request is a clean 409", async () => {
            const a = await r.newAccount(); r.ok(await r.importCsv(a, [{ date: d(3, 5), desc: "Bank charge", amount: "-20.00" }], { withBalance: false })); const [line] = await r.bankLines(a);
            const entry = () => r.req("POST", `/bank-lines/${line.id}/entry`, r.P.admin, { counterAccountId: r.w.accounts.generalLiability });
            const out = await bothAtOnce("JournalEntry", entry, entry);
            assert.equal(out.filter(x => x.status === 201).length, 1, JSON.stringify(out.map(o => [o.status, o.body?.code]))); const loser = out.find(x => x.status !== 201); assert.equal(loser.status, 409, loser.raw.slice(0, 200));
            const c = await r.counts(a); assert.deepEqual([c.groups, c.journalClaims], [1, 1]);
            assert.equal((await r.sql(`SELECT count(*)::int AS n FROM "JournalEntry" WHERE "sourceType"::text = 'MANUAL' AND "sourceId" = $1`, line.id))[0].n, 1, "only one journal was posted for the bank line");
        });
    });

    describe("deleting a statement while one of its lines is being matched", () => {
        it("never leaves a match with no bank line behind: either the delete or the match is refused, and every group still has its bank line", async () => {
            const a = await r.newAccount(); const j = await r.book(a, d(4, 5), 10_000n, "Receipt");
            const st = r.j(r.ok(await r.importCsv(a, [{ date: d(4, 5), desc: "Receipt", amount: "100.00" }], { withBalance: false }))); const [line] = await r.bankLines(a);
            let matchP!: Promise<any>, deleteP!: Promise<any>;
            await r.whileWritesBlocked("BankMatchedJournalLine", async (observer, blocked, release) => {
                matchP = r.match(a, [line.id], [j.lineId]);                                       // has already claimed the bank line (row lock) and stops at claiming the journal line
                await r.until("the match to stop after claiming the bank line", blocked);
                deleteP = r.req("DELETE", `/statements/${st.statement.id}`, r.P.admin);
                let done = false; void deleteP.then(() => { done = true; });
                await r.until("the delete to be waiting on a lock", async () => done || await waitingOn(observer, "%DELETE%BankStatement%") || await waitingOn(observer, "%LedgerAccount%FOR NO KEY UPDATE%") || await waitingOn(observer, "%LedgerAccount%FOR SHARE%"));
                await release();
            });
            const [m, del] = [await matchP, await deleteP];
            const orphans = await r.sql(`SELECT g.id FROM "BankMatchGroup" g WHERE g."ledgerAccountId" = $1 AND g.kind::text <> 'CLEARED' AND NOT EXISTS (SELECT 1 FROM "BankStatementLine" l WHERE l."matchGroupId" = g.id)`, a);
            assert.equal(orphans.length, 0, `a match group lost its bank line: match ${m.status}, delete ${del.status} ${del.raw.slice(0, 120)}`);
            assert.ok(!(m.status === 201 && del.status === 200 && (await r.counts(a)).statements === 0), "both the match and the delete cannot succeed");
        });
    });
});
