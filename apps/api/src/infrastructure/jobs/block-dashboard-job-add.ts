import type { NextFunction, Request, Response } from "express";

/*
| GHSA-r9w7-75q6-r884: Bull Board's "add job" route passes caller-supplied job options (including repeat.pattern) to queue.add(),
| which reaches cron-parser 4.9.0. The dashboard does not need to create jobs, so that one route is refused. Other actions are unchanged.
*/
export function blockDashboardJobAdd(req: Request, res: Response, next: NextFunction): void {
    if (req.method === "POST" && /^\/api\/queues\/[^/]+\/add\/?$/i.test(req.path)) {
        res.status(405).json({ error: "Adding jobs from the dashboard is disabled" });
        return;
    }
    next();
}
