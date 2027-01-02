import { beforeEach, describe, expect, it, vi } from "vitest";

const { API } = vi.hoisted(() => {
const ok = { success: true, message: "", data: { reportCardLetterheadUrl: "https://files/l.png" } };
return { API: { get: vi.fn(async () => ok), post: vi.fn(async () => ok), put: vi.fn(async () => ok), patch: vi.fn(async () => ok), delete: vi.fn(async () => ok) } };
});
vi.mock("@/lib/api/api-client", () => ({ API, apiCall: vi.fn() }));

import { notificationApi } from "@/features/notifications/services/notification.api";
import { schoolSettingsApi } from "@/features/school/services/school-settings.api";
import { studentApi } from "@/features/students/services/student.api";
import { feedbackManagementApi } from "@/features/super-admin/services/feedback-management.api";
import { superAdminApi } from "@/features/super-admin/services/super-admin.api";
import { feeApi } from "@/features/fees/services/fee.api";
import { schoolManagementApi } from "@/features/super-admin/services/school-management.api";

beforeEach(() => vi.clearAllMocks());

describe("Stage 8 corrected routes", () => {
	it("marks one of my notifications read", async () => {
		await notificationApi.markAsRead("r1");
		expect(API.patch).toHaveBeenCalledWith("/notifications/me/r1/read");
	});

	it("deactivates a student with POST, not DELETE", async () => {
		await studentApi.deactivate("s1");
		expect(API.post).toHaveBeenCalledWith("/students/s1/deactivate", {});
		expect(API.delete).not.toHaveBeenCalled();
	});

	it("uploads the letterhead and returns its address", async () => {
		const res = await schoolSettingsApi.uploadLetterhead(new File(["x"], "l.png"));
		expect(API.post).toHaveBeenCalledWith("/school-settings/letterhead", expect.any(FormData), expect.anything());
		expect(res).toMatchObject({ success: true, data: { url: "https://files/l.png" } });
	});

	it("sends a feedback reply to /respond and a status-only change to /status", async () => {
		await feedbackManagementApi.update("f1", { status: "reviewed", response: " Thanks " });
		expect(API.patch).toHaveBeenLastCalledWith("/feedback/f1/respond", { response: "Thanks", status: "reviewed" });
		await feedbackManagementApi.update("f1", { status: "resolved" });
		expect(API.patch).toHaveBeenLastCalledWith("/feedback/f1/status", { status: "resolved" });
	});

	it("resets a school admin password on the users route", async () => {
		await schoolManagementApi.resetAdminPassword("sch1");
		expect(API.post).toHaveBeenCalledWith("/users/schools/sch1/admin/reset-password", {});
	});

	it("impersonates with a reason and deactivates users on the real routes", async () => {
		await superAdminApi.impersonateSchool("sch1", "Support ticket 42");
		expect(API.post).toHaveBeenCalledWith("/platform/schools/sch1/impersonate", { reason: "Support ticket 42" });
		await superAdminApi.deactivateUser("u1");
		expect(API.post).toHaveBeenCalledWith("/users/u1/deactivate", {});
		expect(API.delete).not.toHaveBeenCalled();
	});

	it("reads defaulters from the fees report and maps its rows", async () => {
		API.get.mockResolvedValueOnce({ success: true, message: "", data: { students: [{ studentId: "s1", studentName: "Ada", overdueKobo: 5000, invoices: 2 }] } } as never);
		const res = await feeApi.getDefaulters("t1");
		expect(API.get).toHaveBeenCalledWith("/fees/reports/defaulters", { params: { termId: "t1" } });
		expect(res).toMatchObject({ data: [{ studentId: "s1", studentName: "Ada", totalOwedKobo: 5000, invoiceCount: 2 }] });
	});
});
