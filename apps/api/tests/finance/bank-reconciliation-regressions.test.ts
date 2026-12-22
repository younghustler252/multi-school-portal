/* R3.2 Part 2 (Issue #151): pure regressions for REM-055 (CSV), REM-056 (duplicate identity) and REM-057 (matching). No database: these must FAIL on the unchanged baseline and pass after the narrow fixes. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseBankCsv, isSummaryRow } from "../../src/modules/bank-reconciliation/domain/bank-csv";
import { withDedupeKeys, probeKeys, resolveDuplicates } from "../../src/modules/bank-reconciliation/domain/bank-lines";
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

describe("REM-056: identical transactions across files are compared by count", () => {
    const row = { date: "2026-10-05", amountKobo: 500000n, description: "POS fee", reference: null as string | null };
    const decide = (file: typeof row[], stored: typeof row[], confirmed = false) => {
        const keyed = withDedupeKeys(file), have = new Set(withDedupeKeys(stored).map(l => l.dedupeKey));
        return resolveDuplicates(keyed, new Set(probeKeys(keyed).filter(k => have.has(k))), confirmed);
    };
    it("two identical rows in one file on an empty account are both new", () => { const r = decide([row, row], []); assert.deepEqual([r.fresh.length, r.ambiguous.length], [2, 0]); });
    it("one stored, one in the file (the ordinary overlap) and two stored, two in the file are silent repeats", () => {
        assert.deepEqual([decide([row], [row]).fresh.length, decide([row], [row]).ambiguous.length], [0, 0]); assert.deepEqual([decide([row, row], [row, row]).fresh.length, decide([row, row], [row, row]).ambiguous.length], [0, 0]);
    });
    it("a file with fewer or more copies than stored is ambiguous (never silently collapsed); confirming imports only the surplus", () => {
        const fewer = decide([row], [row, row]); assert.equal(fewer.ambiguous.length, 1); assert.equal(fewer.ambiguous[0].inFile, 1); assert.equal(fewer.ambiguous[0].alreadyStored, 2);
        const more = decide([row, row], [row]); assert.deepEqual([more.ambiguous.length, more.fresh.length], [1, 0]);
        assert.equal(decide([row, row], [row], true).fresh.length, 1, "trusting the stored one, the second copy is new");
    });
    it("distinct bank references keep rows apart", () => { const r = decide([{ ...row, reference: "TX2" }], [{ ...row, reference: "TX1" }]); assert.deepEqual([r.fresh.length, r.ambiguous.length], [1, 0]); });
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
