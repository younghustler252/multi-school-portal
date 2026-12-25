/*
|--------------------------------------------------------------------------
| MATCHING a bank line to the book entry that records the same money. Pure functions.
|
| Both sides are SIGNED the same way: money into the account is positive, money out is negative.
|   bank line  the amount as printed on the statement (credit +, debit -)
|   book line  debit minus credit on the bank account's journal line
| so a pair matches when the two numbers are equal.
|
| Suggestions are one to one: equal amount, dated within a few days of each other. A shared reference or similar wording
| raises the score. Pairs are chosen by a global assignment per group of competing lines (REM-057), not greedily. A suggestion is AMBIGUOUS when another candidate scores just as well (two N50,000 deposits on the same
| day): those are shown for a person to decide and are never applied automatically.
| A deposit that covers several payments (one bank line, many book lines) is matched by hand with checkMatchGroup.
|--------------------------------------------------------------------------
*/

export interface BankFacts { id: string; date: string; amountKobo: bigint; description: string; reference: string | null }
export interface BookFacts { id: string; date: string; amountKobo: bigint; text: string }

export type SuggestionReason = "REFERENCE" | "AMOUNT_AND_DATE";
export interface Suggestion { bankLineId: string; journalLineIds: string[]; score: number; reason: SuggestionReason; ambiguous: boolean }

const MS_PER_DAY = 86_400_000;
export const dayDiff = (a: string, b: string): number =>
    Math.abs(Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / MS_PER_DAY));

const words = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const tokens = (s: string): Set<string> => new Set(words(s).split(" ").filter(t => t.length >= 4));

interface Pair { bank: BankFacts; book: BookFacts; score: number; diff: number; reason: SuggestionReason }

function scorePair(bank: BankFacts, book: BookFacts, diff: number, bankTokens: Set<string>, bookText: string, bookTokens: Set<string>): Pair {
    let score = 100 - diff * 10;
    const ref = words(bank.reference ?? "").replace(/ /g, "");
    const referenceHit = ref.length >= 4 && words(bookText).replace(/ /g, "").includes(ref);
    if (referenceHit) score += 50;
    let shared = 0;
    for (const t of bankTokens) if (bookTokens.has(t)) shared++;
    score += Math.min(20, shared * 5);
    return { bank, book, score, diff, reason: referenceHit ? "REFERENCE" : "AMOUNT_AND_DATE" };
}

export function suggestMatches(bank: BankFacts[], book: BookFacts[], toleranceDays: number): Suggestion[] {
    const byAmount = new Map<string, BookFacts[]>();
    for (const k of book) {
        const key = k.amountKobo.toString();
        (byAmount.get(key) ?? byAmount.set(key, []).get(key)!).push(k);
    }

    const pairs: Pair[] = [];
    for (const b of bank) {
        const candidates = byAmount.get(b.amountKobo.toString());
        if (!candidates) continue;
        const bankTokens = tokens(`${b.description} ${b.reference ?? ""}`);
        for (const k of candidates) {
            const diff = dayDiff(b.date, k.date);
            if (diff > toleranceDays) continue;
            pairs.push(scorePair(b, k, diff, bankTokens, k.text, tokens(k.text)));
        }
    }

    // For each line, how good is its best candidate and how many candidates tie for it
    const best = (side: "bank" | "book") => {
        const m = new Map<string, { score: number; count: number }>();
        for (const p of pairs) {
            const id = side === "bank" ? p.bank.id : p.book.id;
            const cur = m.get(id);
            if (!cur || p.score > cur.score) m.set(id, { score: p.score, count: 1 });
            else if (p.score === cur.score) cur.count++;
        }
        return m;
    };
    const bestForBank = best("bank"), bestForBook = best("book");

    // REM-057: the pairs are chosen by a GLOBAL assignment per connected group of competing lines, never greedily line by line.
    // Objective, in this order: the most pairs, then the highest total score. A pair is shown as ambiguous (left for a person, never applied automatically) when
    // it is not the best candidate of its own bank line or book line, when another assignment is equally good, or when the group is too large to be solved exactly.
    const out: Suggestion[] = [];
    for (const component of components(pairs)) {
        const { chosen, unique } = assign(component);
        for (const p of chosen) {
            const bb = bestForBank.get(p.bank.id)!, bk = bestForBook.get(p.book.id)!;
            const ambiguous = !unique || bb.count > 1 || bk.count > 1 || p.score < bb.score || p.score < bk.score;
            out.push({ bankLineId: p.bank.id, journalLineIds: [p.book.id], score: p.score, reason: p.reason, ambiguous });
        }
    }
    return out.sort((x, y) => y.score - x.score || x.bankLineId.localeCompare(y.bankLineId) || x.journalLineIds[0].localeCompare(y.journalLineIds[0]));
}

/* ---- REM-057: exact assignment inside one group of competing candidates ---- */

const MAX_EXACT_SIDE = 12;      // the smaller side of a group is solved exactly up to this size (bitmask DP); a bigger group is left for manual review

/** The candidate pairs split into groups that share no bank line and no book line (union-find over line ids). */
function components(pairs: Pair[]): Pair[][] {
    const parent = new Map<string, string>();
    const find = (x: string): string => { let r = x; while (parent.get(r)! !== r) r = parent.get(r)!; let c = x; while (parent.get(c)! !== r) { const n = parent.get(c)!; parent.set(c, r); c = n; } return r; };
    const add = (x: string) => { if (!parent.has(x)) parent.set(x, x); };
    for (const p of pairs) { const a = `bank:${p.bank.id}`, b = `book:${p.book.id}`; add(a); add(b); const ra = find(a), rb = find(b); if (ra !== rb) parent.set(ra < rb ? rb : ra, ra < rb ? ra : rb); }
    const groups = new Map<string, Pair[]>();
    for (const p of pairs) { const r = find(`bank:${p.bank.id}`); (groups.get(r) ?? groups.set(r, []).get(r)!).push(p); }
    return [...groups.values()].sort((x, y) => x[0].bank.id.localeCompare(y[0].bank.id) || x[0].book.id.localeCompare(y[0].book.id));
}

/** The best assignment of a group: most pairs, then highest total score, ties broken by ids so the result never changes between runs. `unique` is false when another assignment is equally good. */
function assign(pairs: Pair[]): { chosen: Pair[]; unique: boolean } {
    const banks = [...new Set(pairs.map(p => p.bank.id))].sort(), books = [...new Set(pairs.map(p => p.book.id))].sort();
    if (banks.length === 1 && books.length === 1) return { chosen: pairs.length === 1 ? pairs : [...pairs].sort((a, b) => b.score - a.score).slice(0, 1), unique: true };
    const rowsAreBanks = banks.length >= books.length;               // rows = the larger side, columns (the bitmask) = the smaller side
    const rows = rowsAreBanks ? banks : books, cols = rowsAreBanks ? books : banks;
    if (cols.length > MAX_EXACT_SIDE) return { chosen: greedyFallback(pairs), unique: false };
    const colIndex = new Map(cols.map((c, i) => [c, i])), rowIndex = new Map(rows.map((r, i) => [r, i]));
    const edges: { col: number; p: Pair }[][] = rows.map(() => []);
    for (const p of [...pairs].sort((a, b) => a.bank.id.localeCompare(b.bank.id) || a.book.id.localeCompare(b.book.id))) {
        edges[rowIndex.get(rowsAreBanks ? p.bank.id : p.book.id)!].push({ col: colIndex.get(rowsAreBanks ? p.book.id : p.bank.id)!, p });
    }
    const WEIGHT = 1_000_000;                                           // one more pair always beats any total score
    const full = 1 << cols.length;
    // best[i][mask] = best value using rows i.. with the columns in mask already taken; ways = how many assignments reach it (capped at 2)
    const best: number[][] = Array.from({ length: rows.length + 1 }, () => new Array(full).fill(0));
    const ways: number[][] = Array.from({ length: rows.length + 1 }, () => new Array(full).fill(1));
    for (let i = rows.length - 1; i >= 0; i--) {
        for (let mask = 0; mask < full; mask++) {
            let value = best[i + 1][mask], count = ways[i + 1][mask];                       // this row stays unpaired
            for (const e of edges[i]) {
                if (mask & (1 << e.col)) continue;
                const v = WEIGHT + e.p.score + best[i + 1][mask | (1 << e.col)], c = ways[i + 1][mask | (1 << e.col)];
                if (v > value) { value = v; count = c; } else if (v === value) count = Math.min(2, count + c);
            }
            best[i][mask] = value; ways[i][mask] = count;
        }
    }
    const chosen: Pair[] = []; let mask = 0;
    for (let i = 0; i < rows.length; i++) {
        let pick: { col: number; p: Pair } | null = null, target = best[i][mask];
        for (const e of edges[i]) {
            if (mask & (1 << e.col)) continue;
            if (WEIGHT + e.p.score + best[i + 1][mask | (1 << e.col)] === target) { pick = e; break; }   // first in id order
        }
        if (pick) { chosen.push(pick.p); mask |= 1 << pick.col; }
    }
    return { chosen, unique: ways[0][0] === 1 };
}

/* A group too large to solve exactly: strongest pairs first as before, but every pair is flagged for manual review. */
function greedyFallback(pairs: Pair[]): Pair[] {
    const ordered = [...pairs].sort((a, b) => b.score - a.score || a.diff - b.diff || a.bank.id.localeCompare(b.bank.id) || a.book.id.localeCompare(b.book.id));
    const usedBank = new Set<string>(), usedBook = new Set<string>(), out: Pair[] = [];
    for (const p of ordered) { if (usedBank.has(p.bank.id) || usedBook.has(p.book.id)) continue; usedBank.add(p.bank.id); usedBook.add(p.book.id); out.push(p); }
    return out;
}

/*
| A hand made match may pair several bank lines with several book lines (a deposit covering three payments), as long as
| the two sides add up to the same amount. At least one bank line and one book line are needed.
*/
export type GroupCheck = { ok: true } | { ok: false; reason: "NEEDS_BOTH_SIDES" | "TOTALS_DIFFER"; bankTotalKobo: bigint; bookTotalKobo: bigint };

export function checkMatchGroup(bankAmounts: bigint[], bookAmounts: bigint[]): GroupCheck {
    const bankTotalKobo = bankAmounts.reduce((s, a) => s + a, 0n), bookTotalKobo = bookAmounts.reduce((s, a) => s + a, 0n);
    if (bankAmounts.length === 0 || bookAmounts.length === 0) return { ok: false, reason: "NEEDS_BOTH_SIDES", bankTotalKobo, bookTotalKobo };
    if (bankTotalKobo !== bookTotalKobo) return { ok: false, reason: "TOTALS_DIFFER", bankTotalKobo, bookTotalKobo };
    return { ok: true };
}

/*
| A reversed journal and its reversal cancel each other on the account, so neither needs a bank line. When both are still
| unmatched they are taken out of the lists. (If the original WAS matched to a bank line, its reversal stays: the bank has to
| show the money coming back, and the reversal is matched or recorded like any other line.)
| The reversal's lines are the original's lines with the sides swapped, in the same order, so line n pairs with line n.
*/
export interface PairableBookLine { journalId: string; lineNumber: number; reversalOfJournalId: string | null }

export function dropReversalPairs<T extends PairableBookLine>(lines: T[]): T[] {
    const originals = new Map<string, T>(), reversals = new Map<string, T>();
    for (const l of lines) {
        if (l.reversalOfJournalId) reversals.set(`${l.reversalOfJournalId}:${l.lineNumber}`, l);
        else originals.set(`${l.journalId}:${l.lineNumber}`, l);
    }
    const drop = new Set<T>();
    for (const [key, rev] of reversals) {
        const orig = originals.get(key);
        if (orig) { drop.add(orig); drop.add(rev); }
    }
    return lines.filter(l => !drop.has(l));
}
