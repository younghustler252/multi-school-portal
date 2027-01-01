import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { refreshMayContinue, type RefreshRunState } from "../../src/infrastructure/jobs/analytics-refresh.job";

const running: RefreshRunState = { envEnabled: () => true, isPaused: async () => false, isShuttingDown: () => false };

describe("analytics refresh: continue between schools", () => {
    it("continues only while enabled, not paused and not shutting down", async () => {
        assert.equal(await refreshMayContinue(running), true);
        assert.equal(await refreshMayContinue({ ...running, isShuttingDown: () => true }), false);
        assert.equal(await refreshMayContinue({ ...running, envEnabled: () => false }), false);
        assert.equal(await refreshMayContinue({ ...running, isPaused: async () => true }), false);
    });

    it("stops when the pause state cannot be read", async () => {
        assert.equal(await refreshMayContinue({ ...running, isPaused: async () => { throw new Error("redis down"); } }), false);
    });
});
