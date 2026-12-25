import { createHash } from "crypto";

/*
| DEDUPLICATION. Uploading the same statement twice, or two statements that overlap by a few days, must not create a bank
| transaction twice. Each line gets a key built from what the bank printed: the day, the amount, the reference and the
| wording. Two genuine identical lines on the same day (two N5,000 deposits with the same narration) are told apart by their
| position among the identical ones in the file, so they keep different keys and neither is dropped.
|
| REM-056. That position is only meaningful WITHIN one file. Across files, identical rows are fungible, so the importer compares COUNTS per identical group
| (the rows in the new file against the rows already stored) and only dedupes silently when the two sides agree; a disagreement is ambiguous (the file may show a
| different part of the same day) and needs an explicit confirmation. A bank-provided reference is part of the identity, so rows that carry distinct references never collide.
*/

export interface KeyedLineInput { date: string; amountKobo: bigint; description: string; reference: string | null }

const clean = (s: string | null): string => (s ?? "").toLowerCase().replace(/\s+/g, " ").trim();
const sha = (s: string): string => createHash("sha256").update(s).digest("hex");
const baseOf = (l: KeyedLineInput): string => `${l.date}|${l.amountKobo.toString()}|${clean(l.reference)}|${clean(l.description)}`;

/** The key of the n-th identical line (n starts at 1). */
export const dedupeKeyFor = (l: KeyedLineInput, n: number): string => sha(`${baseOf(l)}#${n}`);

/** The lines with a stable dedupeKey each. Same lines in the same order always give the same keys. `identity` is the same for every identical line; `occurrence` is its position among them in this file. */
export function withDedupeKeys<T extends KeyedLineInput>(lines: T[]): (T & { dedupeKey: string; identity: string; occurrence: number })[] {
    const seen = new Map<string, number>();
    return lines.map(l => {
        const base = baseOf(l);
        const n = (seen.get(base) ?? 0) + 1;
        seen.set(base, n);
        return { ...l, dedupeKey: sha(`${base}#${n}`), identity: sha(base), occurrence: n };
    });
}

export interface AmbiguousGroup { date: string; amountKobo: string; reference: string | null; description: string; inFile: number; alreadyStored: number }

/*
| REM-056 (review correction): duplicate handling is COUNT-based, end to end. Identical rows are fungible, so the only facts that matter are HOW MANY identical rows are stored and
| HOW MANY the file holds. WHICH occurrence numbers are stored does not matter: deleting a statement leaves gaps (only X#2 may remain, or only X#65), and a row must never be imported
| because "its own" positional key happens to be absent. The stored count is read EXACTLY, from the stored rows' own fields (date, amount, reference, description) grouped by the same
| identity the keys are built from, so it does not depend on probing hashes and has no search window. The decision then uses only the two counts:
|   none stored ........... every row of the file is new (own keys 1..n, which are free);
|   stored == in the file ... the whole group is a repeat, whichever numbers remain;
|   anything else ......... ambiguous; refused unless confirmed, and when confirmed exactly (in file - stored) rows are imported under the FIRST FREE occurrence numbers (a number whose
|                           key is not stored), so nothing is imported "by position" and the unique index on (account, dedupeKey) cannot be hit.
*/
type Keyed<T> = T & { dedupeKey: string; identity: string; occurrence: number };
const groupByIdentity = <T extends { identity: string }>(lines: T[]): Map<string, T[]> => {
    const groups = new Map<string, T[]>();
    for (const l of lines) (groups.get(l.identity) ?? groups.set(l.identity, []).get(l.identity)!).push(l);
    return groups;
};

/** A line that is already stored: its fields and the key it was stored under. */
export interface StoredLine extends KeyedLineInput { dedupeKey: string }
/** The same identity `withDedupeKeys` gives every identical line. */
export const identityOf = (l: KeyedLineInput): string => sha(baseOf(l));
/** The stored keys of every group of identical stored lines: its size is the stored count, whatever the occurrence numbers. */
export function storedKeysByIdentity(stored: StoredLine[]): Map<string, Set<string>> {
    const out = new Map<string, Set<string>>();
    for (const l of stored) { const id = identityOf(l); (out.get(id) ?? out.set(id, new Set()).get(id)!).add(l.dedupeKey); }
    return out;
}
/** The distinct dates of a file, which is all the importer needs to read back from the database. */
export const datesOf = (keyed: { date: string }[]): string[] => [...new Set(keyed.map(l => l.date))].sort();

/** Splits the lines of a new file into those to import and those already stored, by COUNT per group of identical lines (see above). */
export function resolveDuplicates<T extends KeyedLineInput & { dedupeKey: string; identity: string; occurrence: number }>(keyed: T[], storedKeys: Map<string, Set<string>>, confirmed: boolean): { fresh: Keyed<T>[]; skipped: number; ambiguous: AmbiguousGroup[] } {
    const ambiguous: AmbiguousGroup[] = [], chosen: { index: number; line: Keyed<T> }[] = [];
    const indexOf = new Map(keyed.map((l, i) => [l, i]));
    for (const g of groupByIdentity(keyed).values()) {
        const taken = storedKeys.get(g[0].identity) ?? new Set<string>(), stored = taken.size;
        if (stored === g.length) continue;                                                       // the same number of identical rows is already stored: a repeat, whichever numbers remain
        if (stored === 0) { for (const l of g) chosen.push({ index: indexOf.get(l)!, line: l }); continue; }
        ambiguous.push({ date: g[0].date, amountKobo: g[0].amountKobo.toString(), reference: g[0].reference, description: g[0].description, inFile: g.length, alreadyStored: stored });
        if (!confirmed) continue;
        const surplus = g.length - stored; if (surplus <= 0) continue;                           // the file holds fewer than are stored: nothing new
        let n = 0;
        for (const l of g.slice(g.length - surplus)) {                                           // exactly the surplus, under the first free numbers
            let key: string; do key = dedupeKeyFor(l, ++n); while (taken.has(key));
            chosen.push({ index: indexOf.get(l)!, line: { ...l, dedupeKey: key, occurrence: n } });
        }
    }
    chosen.sort((x, y) => x.index - y.index);
    return { fresh: chosen.map(c => c.line), skipped: keyed.length - chosen.length, ambiguous };
}

/** One value for a whole file, so importing the very same file again is recognised at once. */
export const statementFingerprint = (dedupeKeys: string[]): string => sha([...dedupeKeys].sort().join("\n"));
