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
});
