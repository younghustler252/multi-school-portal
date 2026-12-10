import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { errorHandler } from "../../src/infrastructure/middleware/error-handler.middleware";

const respond = (err: unknown) => {
    const out: { status?: number; body?: any; headers: Record<string, string> } = { headers: {} };
    const res: any = { setHeader: (k: string, v: string) => { out.headers[k] = v; }, status: (c: number) => { out.status = c; return res; }, json: (b: unknown) => { out.body = b; return res; } };
    errorHandler(err, { method: "GET", originalUrl: "/x" } as any, res, (() => undefined) as any);
    return out;
};

describe("error handler: database pool pressure", () => {
    it("a tenant-pool capacity failure (as Prisma re-throws it, code kept) becomes a retryable 503, not a 500", () => {
        mock.method(console, "error", () => undefined);
        const out = respond({ name: "PrismaClientKnownRequestError", code: "TENANT_POOL_CAPACITY", message: "All 10 tenant database pools are busy" });
        assert.equal(out.status, 503);
        assert.equal(out.body.code, "SERVICE_BUSY");
        assert.equal(out.headers["Retry-After"], "2");
        assert.doesNotMatch(JSON.stringify(out.body), /tenant database pools|schema_/i, "no internals in the response");
        mock.restoreAll();
    });
    it("a restart in progress is also a 503, and ordinary unknown errors are still a 500", () => {
        mock.method(console, "error", () => undefined);
        assert.equal(respond({ code: "TENANT_POOL_SHUTTING_DOWN" }).status, 503);
        assert.equal(respond(new Error("boom")).status, 500);
        mock.restoreAll();
    });
});
