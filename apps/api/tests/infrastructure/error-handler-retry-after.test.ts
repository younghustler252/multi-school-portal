import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { errorHandler } from "../../src/infrastructure/middleware/error-handler.middleware";
import { AppError } from "../../src/shared/errors/domain.errors";
import { TenantAggregationUnavailableError } from "../../src/modules/analytics/tenant-aggregation/tenant-aggregation.errors";
import { UNREADABLE_REASONS } from "../../src/modules/analytics/tenant-aggregation/tenant-aggregation.types";

const respond = (err: unknown) => {
    const out: { status?: number; body?: any; headers: Record<string, string> } = { headers: {} };
    const res: any = { setHeader: (k: string, v: string) => { out.headers[k] = v; }, status: (c: number) => { out.status = c; return res; }, json: (b: unknown) => { out.body = b; return res; } };
    errorHandler(err, { method: "GET", originalUrl: "/x" } as any, res, (() => undefined) as any);
    return out;
};

describe("error handler: Retry-After from an AppError (used by TENANT_AGGREGATION_UNAVAILABLE)", () => {
    it("TENANT_AGGREGATION_UNAVAILABLE is a 503 with Retry-After and counts-only details", () => {
        mock.method(console, "error", () => undefined);
        const reasons = Object.fromEntries(UNREADABLE_REASONS.map(r => [r, r === "timeout" ? 3 : 0])) as any;
        const out = respond(new TenantAggregationUnavailableError({ candidateSchools: 4, readSchools: 0, unreadableSchools: 3, notProvisionedSchools: 1, complete: false, unreadableByReason: reasons }, 7));
        assert.equal(out.status, 503);
        assert.equal(out.body.code, "TENANT_AGGREGATION_UNAVAILABLE");
        assert.equal(out.headers["Retry-After"], "7");
        assert.deepEqual(out.body.details.unreadableByReason.timeout, 3);
        assert.doesNotMatch(JSON.stringify(out.body), /school_|schemaName|schoolId/i);
        mock.restoreAll();
    });
    it("other AppErrors do not get a Retry-After header, and a non-positive or non-numeric value is ignored", () => {
        mock.method(console, "error", () => undefined);
        assert.equal(respond(new AppError("nope", 403, true, "FORBIDDEN")).headers["Retry-After"], undefined);
        assert.equal(respond(Object.assign(new AppError("x", 503, true, "X"), { retryAfterSeconds: 0 })).headers["Retry-After"], undefined);
        assert.equal(respond(Object.assign(new AppError("x", 503, true, "X"), { retryAfterSeconds: "soon" })).headers["Retry-After"], undefined);
        mock.restoreAll();
    });
});
