import type { MoneyCount } from "../repositories/platform-metrics.repository";

/* Exact decimal sum of kobo strings (BigInt) and of their counts. Money never passes through a JS number (R5.1 convention; 6.0 conventions). */
export function sumMoney(xs: readonly MoneyCount[]): MoneyCount {
    return { amountKobo: xs.reduce((a, x) => a + BigInt(x.amountKobo), 0n).toString(), count: xs.reduce((a, x) => a + x.count, 0) };
}
