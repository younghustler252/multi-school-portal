import { describe, expect, it, vi } from "vitest";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { attendanceMarksQueryOptions } from "@/features/attendance/hooks/use-attendance";
import { attendanceApi } from "@/features/attendance/services/attendance.api";
import type { AttendanceMark } from "@/features/attendance/types/attendance.types";

vi.mock("@/features/attendance/services/attendance.api", () => ({ attendanceApi: { list: vi.fn() } }));

const mark = (studentId: string): AttendanceMark => ({
	id: `m-${studentId}`, date: "2026-11-05", status: "present", note: null, student: { id: studentId, name: studentId, admissionNumber: null },
	class: null, term: null, markedBy: null, markedAt: "2026-11-05T08:00:00Z", updatedAt: "2026-11-05T08:00:00Z",
});
const page = (studentId: string) => ({ data: [mark(studentId)], meta: {} as never });

describe("attendanceMarksQueryOptions", () => {
	it("has no placeholderData, so a child that is not loaded yet is never shown another child's marks", () => {
		expect("placeholderData" in attendanceMarksQueryOptions({ studentId: "child-a" })).toBe(false);
	});

	it("an observer that moves from child A to child B reports no data while B loads, then B's marks", async () => {
		const list = vi.mocked(attendanceApi.list);
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

		list.mockResolvedValueOnce(page("child-a"));
		const observer = new QueryObserver(client, attendanceMarksQueryOptions({ studentId: "child-a", limit: 100 }));
		const unsubscribe = observer.subscribe(() => undefined);
		await vi.waitFor(() => expect(observer.getCurrentResult().data?.data[0].student?.id).toBe("child-a"));

		let release: (value: ReturnType<typeof page>) => void = () => undefined;
		list.mockReturnValueOnce(new Promise((resolve) => { release = resolve; }) as never);
		observer.setOptions(attendanceMarksQueryOptions({ studentId: "child-b", limit: 100 }));

		const loading = observer.getCurrentResult();
		expect(loading.data).toBeUndefined(); // with keepPreviousData this would be child A's marks
		expect(loading.isPending).toBe(true);

		release(page("child-b"));
		await vi.waitFor(() => expect(observer.getCurrentResult().data?.data[0].student?.id).toBe("child-b"));
		unsubscribe();
		client.clear();
	});

	it("switching back to a child that was already loaded shows that child's own cached marks", async () => {
		const list = vi.mocked(attendanceApi.list);
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		list.mockResolvedValueOnce(page("child-a"));
		await client.fetchQuery(attendanceMarksQueryOptions({ studentId: "child-a" }));
		list.mockReturnValueOnce(new Promise(() => undefined) as never);
		const observer = new QueryObserver(client, attendanceMarksQueryOptions({ studentId: "child-b" }));
		expect(observer.getCurrentResult().data).toBeUndefined();
		observer.setOptions(attendanceMarksQueryOptions({ studentId: "child-a" }));
		expect(observer.getCurrentResult().data?.data[0].student?.id).toBe("child-a");
		client.clear();
	});
});
