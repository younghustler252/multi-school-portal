import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import express from "express";
import { blockDashboardJobAdd } from "../../src/infrastructure/jobs/block-dashboard-job-add";

describe("dashboard add-job route is refused (GHSA-r9w7-75q6-r884)", () => {
    it("blocks every spelling Express would route to the handler, and lets other actions through", async () => {
        const app = express(), router = express.Router();
        router.use((_req, res) => { res.status(200).end(); });            // stands in for Bull Board
        app.use("/admin/queues", blockDashboardJobAdd, router);
        const server = app.listen(0);
        const status = async (method: string, path: string) =>
            (await fetch(`http://127.0.0.1:${(server.address() as any).port}/admin/queues${path}`, { method })).status;
        try {
            for (const p of ["/api/queues/q/add", "/api/queues/q/add/", "/API/Queues/q/ADD", "/api/queues/q/add?x=1"]) assert.equal(await status("POST", p), 405, p);
            assert.equal(await status("PUT", "/api/queues/q/retry/failed"), 200);
            assert.equal(await status("GET", "/api/queues"), 200);
        } finally { server.close(); }
    });

    it("the dashboard is mounted behind the block", () => {
        const app = readFileSync(join(process.cwd(), "src/app.ts"), "utf8");
        assert.match(app, /blockDashboardJobAdd,\s*createBullBoardRouter\(\)/);
    });
});
