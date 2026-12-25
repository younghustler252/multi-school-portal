/* R3.2 Part 2 (Issue #151): pure regressions for REM-055 (CSV), REM-056 (duplicate identity) and REM-057 (matching). No database: these must FAIL on the unchanged baseline and pass after the narrow fixes. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseBankCsv, isSummaryRow } from "../../src/modules/bank-reconciliation/domain/bank-csv";
import { withDedupeKeys, storedKeysByIdentity, resolveDuplicates, dedupeKeyFor, datesOf } from "../../src/modules/bank-reconciliation/domain/bank-lines";
import { suggestMatches } from "../../src/modules/bank-reconciliation/domain/matching";

describe("REM-055: a malformed transaction is never mistaken for a summary row", () => {
    it("an unreadable date with 'balance', 'total', 'opening', 'closing' or 'summary' inside a real narration is a problem, not a skipped row", () => {
        for (const narration of ["Balance transfer to savings", "Total payment to supplier", "Opening of new account fee", "Closing the account fee", "Summary of charges refund", "Brought forward invoice 4"]) {
            const p = parseBankCsv(`Date,Description,Amount\n05/10/2026,Salary,1000.00\n31-31-2026,${narration},-2500.00\n`);
            assert.equal(p.lines.length, 1, narration); assert.deepEqual(p.problems.map(x => x.row), [3], `${narration}: the transaction is reported, not dropped`);
        }
    });
    it("genuine summary rows (whole-cell labels) are still ignored, whatever their amounts", () => {
        const text = "Date,Description,Debit,Credit,Balance\n,Opening Balance,,,5000.00\n05/10/2026,Salary,,1000.00,6000.00\n,Total,500.00,1000.00,\n,TOTAL DEBITS,500.00,,\n,Balance b/f,,,5000.00\n,Closing Balance,,,6000.00\n,Carried forward,,,6000.00\n";
        const p = parseBankCsv(text); assert.equal(p.lines.length, 1); assert.deepEqual(p.problems, []);
        for (const c of ["Opening Balance", "CLOSING BALANCE", "Balance brought forward", "Totals", "Sub-total", "Statement summary"]) assert.equal(isSummaryRow(["", c, "1.00"]), true, c);
        for (const c of ["balance transfer", "Total payment to supplier", "Opening fee", "Closing the account fee"]) assert.equal(isSummaryRow(["", c, "1.00"]), false, c);
    });
});

describe("REM-056: identical transactions across files are compared by count, never by position", () => {
    const row = { date: "2026-10-05", amountKobo: 500000n, description: "POS fee", reference: null as string | null };
    /** `stored` = the occurrence NUMBERS of this row that are stored (any set, gaps allowed); `file` = how many copies the new file holds. */
    const decide = async (file: number, stored: number[], confirmed = false, r = row) => {
        const keyed = withDedupeKeys(Array.from({ length: file }, () => r)); const have = new Set(stored.map(n => dedupeKeyFor(r, n)));
        const out = resolveDuplicates(keyed, storedKeysByIdentity(stored.map(n => ({ ...r, dedupeKey: dedupeKeyFor(r, n) }))), confirmed);
        return { ...out, newNumbers: out.fresh.map(l => l.occurrence), usedKeys: out.fresh.map(l => l.dedupeKey), collides: out.fresh.some(l => have.has(l.dedupeKey)) };
    };
    it("two identical rows in one file on an empty account are both new (own numbers 1 and 2)", async () => { const r = await decide(2, []); assert.deepEqual([r.fresh.length, r.ambiguous.length, r.newNumbers], [2, 0, [1, 2]]); });
    it("equal counts are silent repeats (contiguous numbers)", async () => {
        for (const [file, stored] of [[1, [1]], [2, [1, 2]], [3, [1, 2, 3]]] as [number, number[]][]) { const r = await decide(file, stored); assert.deepEqual([r.fresh.length, r.ambiguous.length], [0, 0], `${file} vs ${stored}`); }
    });
    it("EQUAL counts are a repeat whichever numbers remain stored: a gap never makes a row new (the review's sequence: only X#2 remains, a one-row file)", async () => {
        for (const [file, stored] of [[1, [2]], [1, [3]], [1, [7]], [2, [2, 5]], [2, [1, 3]], [3, [2, 4, 9]]] as [number, number[]][]) {
            const r = await decide(file, stored); assert.deepEqual([r.fresh.length, r.skipped, r.ambiguous.length], [0, file, 0], `${file} rows vs stored numbers ${stored}`);
        }
    });
    it("a file with fewer or more copies than stored is ambiguous (never silently collapsed); unconfirmed it writes nothing", async () => {
        const fewer = await decide(1, [1, 2]); assert.deepEqual([fewer.ambiguous.length, fewer.fresh.length], [1, 0]); assert.deepEqual([fewer.ambiguous[0].inFile, fewer.ambiguous[0].alreadyStored], [1, 2]);
        const more = await decide(2, [1]); assert.deepEqual([more.ambiguous.length, more.fresh.length], [1, 0]);
        const gap = await decide(2, [3]); assert.deepEqual([gap.ambiguous.length, gap.fresh.length], [1, 0]);
    });
    it("confirmed: exactly the SURPLUS is imported (in file minus stored), never more, and never fewer than the file holds beyond what is stored", async () => {
        assert.equal((await decide(2, [1], true)).fresh.length, 1);
        assert.equal((await decide(3, [1], true)).fresh.length, 2);
        assert.equal((await decide(2, [3], true)).fresh.length, 1, "stored count 1, file 2: one new row even though neither own number 1 nor 2 is stored");
        assert.equal((await decide(3, [2], true)).fresh.length, 2, "the old per-row key check imported 2 here only by luck of position");
        assert.equal((await decide(1, [1, 2], true)).fresh.length, 0, "the file holds fewer than are stored: nothing new");
    });
    it("confirmed surplus rows take the FIRST FREE occurrence numbers and never a stored one (so the unique index cannot be hit)", async () => {
        const gapFirst = await decide(2, [2], true); assert.deepEqual(gapFirst.newNumbers, [1]); assert.equal(gapFirst.collides, false);
        const gapAfter = await decide(2, [3], true); assert.deepEqual(gapAfter.newNumbers, [1]);
        const several = await decide(5, [2, 4], true); assert.deepEqual(several.newNumbers, [1, 3, 5]); assert.equal(several.collides, false);
        const contiguous = await decide(3, [1, 2], true); assert.deepEqual(contiguous.newNumbers, [3]);
        assert.deepEqual(new Set(several.usedKeys).size, several.usedKeys.length, "no two rows share a key");
    });
    it("stored numbers anywhere, however far apart, are counted exactly (no search window)", async () => {
        const eq = await decide(2, [1, 65]); assert.deepEqual([eq.fresh.length, eq.ambiguous.length], [0, 0], "two stored (1 and 65) equal the file's two: a repeat");
        const lone = await decide(1, [1000]); assert.deepEqual([lone.fresh.length, lone.ambiguous.length], [0, 0], "one stored as #1000 equals one in the file");
        const surplus = await decide(3, [1000], true); assert.deepEqual([surplus.fresh.length, surplus.newNumbers], [2, [1, 2]]);
        const wide = await decide(2, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 100]); assert.deepEqual([wide.fresh.length, wide.ambiguous[0].alreadyStored], [0, 26]);
    });
    it("only the dates of the file are read back, once each", () => { assert.deepEqual(datesOf(withDedupeKeys([row, row, { ...row, date: "2026-10-04" }])), ["2026-10-04", "2026-10-05"]); });
    it("different rows are independent groups; a different bank reference is a different transaction", async () => {
        const other = { ...row, description: "Transfer" };
        const keyed = withDedupeKeys([row, other, other]);
        const stored = storedKeysByIdentity([{ ...row, dedupeKey: dedupeKeyFor(row, 2) }, { ...other, dedupeKey: dedupeKeyFor(other, 1) }]);
        const r = resolveDuplicates(keyed, stored, false);
        assert.deepEqual(r.ambiguous.map(a => a.description), ["Transfer"], "row: 1 vs 1 stored (as #2) is a repeat; Transfer: 2 vs 1 is ambiguous");
        const ref = await decide(1, [1], false, { ...row, reference: "TX2" }); assert.equal(ref.fresh.length, 0, "same row, same reference, one stored: a repeat");
        const distinct = withDedupeKeys([{ ...row, reference: "TX2" }]);
        assert.equal(resolveDuplicates(distinct, storedKeysByIdentity([{ ...row, reference: "TX1", dedupeKey: dedupeKeyFor({ ...row, reference: "TX1" }, 1) }]), false).fresh.length, 1, "a different reference is a different transaction");
    });
});

describe("REM-057: suggestions come from a global assignment, never a greedy local one", () => {
    const bank = (id: string, date: string, amount = 100n, description = "x") => ({ id, date, amountKobo: amount, description, reference: null });
    const book = (id: string, date: string, amount = 100n, text = "z") => ({ id, date, amountKobo: amount, text });
    it("the strongest pair would take the only candidate of another line: both pairs are found (the larger matching) and both are flagged for review", () => {
        const s = suggestMatches([bank("b1", "2026-10-05"), bank("b2", "2026-10-08")], [book("k1", "2026-10-05"), book("k2", "2026-10-03")], 3);
        assert.deepEqual(s.map(x => [x.bankLineId, x.journalLineIds[0]]).sort(), [["b1", "k2"], ["b2", "k1"]]); assert.ok(s.every(x => x.ambiguous), "a pair that is not each line's best is never auto-applied");
    });
    it("a clearly best, unique assignment is not ambiguous", () => {
        const s = suggestMatches([bank("b1", "2026-10-05", 100n, "school fees"), bank("b2", "2026-10-20", 700n, "rent")], [book("k1", "2026-10-05", 100n, "school fees"), book("k2", "2026-10-20", 700n, "rent")], 3);
        assert.equal(s.length, 2); assert.ok(s.every(x => !x.ambiguous));
    });
    it("equally good alternatives are ambiguous; the result does not depend on input order", () => {
        const banks = [bank("b1", "2026-10-05"), bank("b2", "2026-10-05")], books = [book("k1", "2026-10-05"), book("k2", "2026-10-05")];
        const a = suggestMatches(banks, books, 3), b = suggestMatches([...banks].reverse(), [...books].reverse(), 3);
        assert.ok(a.every(x => x.ambiguous)); assert.deepEqual(a, b, "deterministic");
    });
    it("a group too large to solve exactly is flagged as a whole, never applied", () => {
        const banks = Array.from({ length: 14 }, (_, i) => bank(`b${String(i).padStart(2, "0")}`, "2026-10-05")), books = Array.from({ length: 14 }, (_, i) => book(`k${String(i).padStart(2, "0")}`, "2026-10-05"));
        const s = suggestMatches(banks, books, 3); assert.equal(s.length, 14); assert.ok(s.every(x => x.ambiguous));
    });
    it("lines that cannot compete are matched independently", () => { const s = suggestMatches([bank("b1", "2026-10-05", 100n), bank("b2", "2026-10-06", 200n)], [book("k1", "2026-10-05", 100n), book("k2", "2026-10-06", 200n)], 3); assert.equal(s.length, 2); assert.ok(s.every(x => !x.ambiguous)); });
});
