import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { access } from "./helpers";

describe("R2.4 W3 ?revision on the document endpoints", () => {
	// Importing the controller loads the application container (through the access middleware), so release what it opened.
	after(async () => {
		const { disposeContainer } = await import("../../src/container");
		await disposeContainer().catch(() => undefined);
		const { redisConnection } = await import("../../src/infrastructure/jobs/connection");
		redisConnection.disconnect();
	});

	it("is passed to request, status and download, and refused when it is not a revision number", async () => {
		const { ReportCardController } = await import("../../src/modules/report-cards/controllers/report-card.controller");
		const seen: unknown[] = [];
		const spy = (result: unknown) => ({ execute: async (...args: unknown[]) => { seen.push(args[args.length - 1]); return result; } });
		const c = new ReportCardController({ requestReportDocumentUseCase: spy({ state: "pending" }), reportDocumentStatusUseCase: spy({ state: "ready" }), downloadReportDocumentUseCase: spy({ buffer: Buffer.alloc(0), filename: "a.pdf" }) } as any);
		const errors: unknown[] = [];
		const res: any = { status: () => res, json: () => res, send: () => res, setHeader: () => res };
		const call = async (query: Record<string, string>) => {
			const req: any = { params: { id: "0b6f6c1e-7a43-4e6f-9d2a-1c9f3b0a5e11" }, query, schoolId: "sch", access: access({ can: ["report_cards.view"] }), auth: { userId: "u1" } };
			for (const handler of [c.requestDocument, c.documentStatus, c.downloadDocument]) await handler(req, res, (e: unknown) => { errors.push(e); });
		};
		await call({ revision: "1" });
		await call({});
		assert.deepEqual([errors, seen], [[], [1, 1, 1, undefined, undefined, undefined]]);
		await call({ revision: "zero" });
		assert.deepEqual([errors.length, seen.length], [3, 6]);
	});
});
