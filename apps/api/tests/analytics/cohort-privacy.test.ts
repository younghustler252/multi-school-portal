/* R5.2.3 / S3, D11: the small-cohort rule (pure). */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { applyCohortThreshold, SMALL_COHORT_THRESHOLD, thresholdSingle } from "../../src/modules/analytics/domain/cohort-privacy";

const cells = (o: Record<string, number>) => Object.entries(o).map(([key, count]) => ({ key, count }));

describe("D11 small-cohort rule", () => {
    it("the threshold is 5 schools", () => assert.equal(SMALL_COHORT_THRESHOLD, 5));

    it("cells of 5 or more, and empty cells, are shown as they are", () => {
        assert.deepEqual(applyCohortThreshold(cells({ active: 5, pending: 0, suspended: 40 })), [
            { key: "active", count: 5, suppressed: false }, { key: "pending", count: 0, suppressed: false }, { key: "suspended", count: 40, suppressed: false }]);
    });

    it("a cell of 1..4 is never shown alone: it is merged into `other`, which is withheld while it is still below 5", () => {
        for (const n of [1, 2, 3, 4]) {
            const out = applyCohortThreshold(cells({ active: 30, pending: n }));
            assert.deepEqual(out, [{ key: "active", count: 30, suppressed: false }, { key: "other", count: null, suppressed: true }], `n=${n}`);
            assert.ok(!JSON.stringify(out).includes("pending"), "the merged key is not named");
        }
    });

    it("small cells merge together; the merge is shown once it reaches 5, withheld below 5", () => {
        assert.deepEqual(applyCohortThreshold(cells({ a: 40, b: 3, c: 2 })), [{ key: "a", count: 40, suppressed: false }, { key: "other", count: 5, suppressed: false }]);
        assert.deepEqual(applyCohortThreshold(cells({ a: 40, b: 2, c: 2 })), [{ key: "a", count: 40, suppressed: false }, { key: "other", count: null, suppressed: true }]);
    });

    it("no value 1..4 survives anywhere in the output, for every combination of small and large cells", () => {
        for (let a = 0; a <= 8; a++) for (let b = 0; b <= 8; b++) for (let c = 0; c <= 8; c++) {
            const out = applyCohortThreshold(cells({ a, b, c }));
            for (const cell of out) assert.ok(cell.count === null || cell.count === 0 || cell.count >= 5, JSON.stringify({ a, b, c, out }));
            assert.equal(out.filter(x => x.key === "other").length <= 1, true);
        }
    });

    it("a lower threshold is only a parameter of the pure function", () => assert.deepEqual(applyCohortThreshold(cells({ a: 2 }), 2), [{ key: "a", count: 2, suppressed: false }]));

    it("single-cell figures: 0 and 5+ are shown, 1..4 are withheld", () => {
        assert.deepEqual(thresholdSingle(0), { count: 0, suppressed: false });
        assert.deepEqual(thresholdSingle(4), { count: null, suppressed: true });
        assert.deepEqual(thresholdSingle(5), { count: 5, suppressed: false });
    });
});
