import { describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), downloadFile: vi.fn() }));
vi.mock("@/lib/api/api-client", () => ({ API: api }));
import { reportCardApi } from "@/features/report-cards/services/report-card.api";

describe("PDF of the revision on screen", () => {
	it("carries ?revision through request, status and download, and omits it for the current default", async () => {
		api.post.mockResolvedValue({ success: true, data: { state: "pending" } });
		api.get.mockResolvedValue({ success: true, data: { state: "ready" } });
		api.downloadFile.mockResolvedValue(new Blob(["%PDF"]));
		vi.useFakeTimers();
		try {
			for (const [revision, query] of [[1, "?revision=1"], [undefined, ""]] as const) {
				const done = reportCardApi.downloadPdf("r1", revision);
				await vi.runAllTimersAsync();
				await done;
				expect(api.post).toHaveBeenLastCalledWith(`/report-cards/r1/document${query}`);
				expect(api.get).toHaveBeenLastCalledWith(`/report-cards/r1/document${query}`);
				expect(api.downloadFile).toHaveBeenLastCalledWith(`/report-cards/r1/document/download${query}`);
			}
		} finally { vi.useRealTimers(); }
	});
});
