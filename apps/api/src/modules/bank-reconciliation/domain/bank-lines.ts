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

/**
 * Splits the lines of a new file into those to import and those already stored, group by group of identical lines.
 * `storedKeys` holds which of the probe keys (n = 1 .. inFile + PROBE) exist already. Equal counts: the file repeats what is stored (skip). None stored: all new.
 * Different counts: AMBIGUOUS. With `confirmed` the stored count is trusted (import only the surplus, which is what the old behaviour did silently).
 */
export const PROBE = 20;
export function probeKeys<T extends KeyedLineInput>(keyed: (T & { identity: string })[]): string[] {
    const groups = new Map<string, (T & { identity: string })[]>();
    for (const l of keyed) (groups.get(l.identity) ?? groups.set(l.identity, []).get(l.identity)!).push(l);
    const keys: string[] = [];
    for (const g of groups.values()) for (let n = 1; n <= g.length + PROBE; n++) keys.push(dedupeKeyFor(g[0], n));
    return keys;
}
export function resolveDuplicates<T extends KeyedLineInput & { dedupeKey: string; identity: string; occurrence: number }>(keyed: T[], existing: Set<string>, confirmed: boolean): { fresh: T[]; skipped: number; ambiguous: AmbiguousGroup[] } {
    const groups = new Map<string, T[]>();
    for (const l of keyed) (groups.get(l.identity) ?? groups.set(l.identity, []).get(l.identity)!).push(l);
    const ambiguous: AmbiguousGroup[] = [], fresh: T[] = [];
    for (const g of groups.values()) {
        let stored = 0;
        for (let n = 1; n <= g.length + PROBE; n++) if (existing.has(dedupeKeyFor(g[0], n))) stored++;
        if (stored > 0 && stored !== g.length) {
            ambiguous.push({ date: g[0].date, amountKobo: g[0].amountKobo.toString(), reference: g[0].reference, description: g[0].description, inFile: g.length, alreadyStored: stored });
            if (!confirmed) continue;
        }
        for (const l of g) if (!existing.has(l.dedupeKey)) fresh.push(l);
    }
    fresh.sort((a, b) => keyed.indexOf(a) - keyed.indexOf(b));
    return { fresh, skipped: keyed.length - fresh.length, ambiguous };
}

/** One value for a whole file, so importing the very same file again is recognised at once. */
export const statementFingerprint = (dedupeKeys: string[]): string => sha([...dedupeKeys].sort().join("\n"));
