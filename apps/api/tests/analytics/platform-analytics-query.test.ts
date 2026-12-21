/* R5.2.3 / S3: the query contract of the platform metric routes (zod). */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PlatformAnalyticsQuery } from "../../src/modules/analytics/dtos/platform-analytics.dto";

describe("S3 query contract: strict, aggregate-only", () => {
    it("refuses schoolId, include, free text, pagination and any unknown key; accepts the four documented keys", () => {
        for (const bad of [{ schoolId: "x" }, { include: "tenant" }, { q: "abc" }, { page: "1" }, { limit: "5" }, { branchId: "x" }, { granularity: "year" }, { weekStart: "friday" }, { from: "2026-02-30" }])
            assert.equal(PlatformAnalyticsQuery.safeParse(bad).success, false, JSON.stringify(bad));
        assert.equal(PlatformAnalyticsQuery.safeParse({ from: "2026-12-01", to: "2026-12-10", granularity: "day", weekStart: "sunday" }).success, true);
        assert.equal(PlatformAnalyticsQuery.safeParse({}).success, true);
    });
});

