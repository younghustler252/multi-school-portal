/*
|--------------------------------------------------------------------------
| SMALL-COHORT RULE (R5.2.3 / S3, owner decision D11). Pure.
| The cohort unit is a SCHOOL. A categorical breakdown of schools (status, verification, "not provisioned") must not isolate fewer
| than SMALL_COHORT_THRESHOLD (5) schools:
|   - a cell with 0 schools is kept (it isolates nobody);
|   - cells with 1..4 schools are MERGED into one `other` cell (the keys that were merged are never named);
|   - if the merged `other` is still below the threshold, its count is withheld (`count: null, suppressed: true`).
| Totals (for example P-1) and time-series totals are NOT cells of a breakdown and are not touched. No two-dimensional combination
| is ever produced. Limitation (documented, owner decision): a withheld `other` can be inferred by subtracting the visible cells from
| the platform total, which the roadmap requires to be shown; this rule stops a SINGLE cell from naming a tiny group, not subtraction.
|--------------------------------------------------------------------------
*/
export const SMALL_COHORT_THRESHOLD = 5;

export interface RawCell<K extends string = string> { key: K; count: number }
export interface PublicCell<K extends string = string> { key: K | "other"; count: number | null; suppressed: boolean }

export function applyCohortThreshold<K extends string>(cells: readonly RawCell<K>[], threshold: number = SMALL_COHORT_THRESHOLD): PublicCell<K>[] {
    const out: PublicCell<K>[] = [];
    let mergedCount = 0, mergedCells = 0;
    for (const c of cells) {
        if (c.count > 0 && c.count < threshold) { mergedCount += c.count; mergedCells++; }
        else out.push({ key: c.key, count: c.count, suppressed: false });
    }
    if (mergedCells > 0) out.push(mergedCount < threshold ? { key: "other", count: null, suppressed: true } : { key: "other", count: mergedCount, suppressed: false });
    return out;
}

/** A single-cell figure that counts schools (for example "not provisioned"): shown, or withheld when it is 1..4. */
export function thresholdSingle(count: number, threshold: number = SMALL_COHORT_THRESHOLD): { count: number | null; suppressed: boolean } {
    return count > 0 && count < threshold ? { count: null, suppressed: true } : { count, suppressed: false };
}
