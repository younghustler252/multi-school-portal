import { afterEach, describe, expect, it, vi } from "vitest";
import { DESK_ROUTES } from "@schoolos/contracts";

const apiCall = vi.fn<(config: unknown) => Promise<object>>(async () => ({}));
vi.mock("@/lib/api/api-client", () => ({ apiCall: (c: unknown) => apiCall(c) }));
import { reportDeskApi } from "@/features/report-desk/services/report-desk.api";

afterEach(() => apiCall.mockClear());

describe("reportDeskApi", () => {
	it("calls only the Piece 3-5 routes, never a legacy or /publish URL", async () => {
		await reportDeskApi.overview({}); await reportDeskApi.queue({ page: 1 }); await reportDeskApi.workspace("c1"); await reportDeskApi.clarifications("c1");
		for (const a of ["submit", "correct", "recall", "claim", "approve"] as const) await reportDeskApi[a]("c1");
		await reportDeskApi.return("c1", { reason: "x" }); await reportDeskApi.returnApproved("c1", { reason: "x" });
		await reportDeskApi.reassign("c1", { reviewerUserId: "u", reason: "x" }); await reportDeskApi.clarify("c1", { message: "hi" });
		const urls = apiCall.mock.calls.map(c => (c[0] as { url: string }).url);
		expect(urls).toHaveLength(13);
		for (const u of urls) {
			expect(u.startsWith("/report-cards/")).toBe(true);
			expect(u).not.toMatch(/publish|\/bulk|\/send|\/me$|my-children/);
		}
		expect(urls).toContain(DESK_ROUTES.queue);
		expect(urls).toContain(DESK_ROUTES.action("c1", "return-approved"));
	});
	it("drops empty filters from the query string", async () => {
		await reportDeskApi.queue({ classId: "", status: undefined, page: 2 });
		expect((apiCall.mock.calls[0][0] as { params: object }).params).toEqual({ page: 2 });
	});
});
