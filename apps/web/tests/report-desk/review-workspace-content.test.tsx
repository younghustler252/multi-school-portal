// @vitest-environment jsdom
import * as matchers from "@testing-library/jest-dom/matchers";
import { cleanup, render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeskOverview, ReviewWorkspace } from "@schoolos/contracts";
import { readSnapshot } from "@/features/report-desk/lib/snapshot";

expect.extend(matchers);

const api = vi.hoisted(() => ({ workspace: vi.fn(), clarifications: vi.fn() }));
vi.mock("@/features/report-desk/services/report-desk.api", () => ({ reportDeskApi: api }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
import { ReviewWorkspaceSheet } from "@/features/report-desk/components/review-workspace";

const snapshot = {
	version: 1, generatedAt: "2026-12-10T09:00:00.000Z", fingerprint: ["a"], session: "2026/2027", term: "First term", class: { id: "c1", name: "JSS 1A", level: "JSS1" },
	student: { id: "s1", firstName: "Ada", lastName: "Obi", admissionNumber: "A-001", gender: "F" },
	result: {
		subjects: [
			{ classSubjectId: "cs1", subjectName: "Mathematics", teacher: "Mr Bello", ca: 28, exam: 55, total: 83, grade: "A", remark: "Excellent", isPass: true, position: 2, outOf: 30,
				parts: [{ position: 1, name: "Test 1", kind: "ca", maxScore: 15, score: 14, absent: false }, { position: 2, name: "Exam", kind: "exam", maxScore: 60, score: 55, absent: false }] },
			{ classSubjectId: "cs2", subjectName: "English", teacher: null, ca: null, exam: null, total: null, grade: null, remark: null, isPass: null, position: null, outOf: null,
				parts: [{ position: 1, name: "Test 1", kind: "ca", maxScore: 15, score: null, absent: true }] },
		],
		missing: [{ classSubjectId: "cs3", subjectName: "Civic Education" }],
		totalScore: 83, averageScore: 83, subjectsCounted: 1, overallGrade: { grade: "A", remark: "Distinction", isPass: true }, position: 3, outOf: 30,
	},
	attendance: { marked: 60, present: 55, absent: 3, late: 1, excused: 1 },
};

const workspace = (o: Partial<ReviewWorkspace> = {}, snap: unknown = snapshot): ReviewWorkspace => ({
	card: { id: "card1", student: { id: "s1", name: "Ada Obi", admissionNumber: "A-001" }, class: { id: "c1", name: "JSS 1A" }, term: { id: "t1", name: "First term", session: "2026/2027" } },
	current: { revisionId: "r1", number: 2, status: "approved", origin: "generated", basedOnNumber: null, amendmentReason: null, submittedAt: null, submittedBy: null,
		content: { snapshot: snap, teacherRemark: null, principalRemark: null, totalScore: 83, averageScore: 83, position: 3, outOf: 30, missingSubjects: [], incompleteOverride: false, contentHash: null } },
	readiness: { stale: false, staleReason: null, missingSubjects: [], blockers: [], readyForPublication: false },
	workflow: { status: "approved", attention: [], reviewer: null, assignments: [], approvalEffective: true, approvals: [{ actionId: "ap1", by: { userId: "u1", name: "Mrs Eze" }, at: "2026-12-18T10:30:00Z" }] },
	actions: [], released: { current: null, history: [] }, can: { review: true, reassign: false, release: false }, ...o,
});
const overview = { term: { id: "t1", name: "First term", session: "2026/2027" }, scope: "ALL", filterOptions: { branches: [], classes: [], teachers: [] }, can: { review: true, reassign: false, publish: false } } as unknown as DeskOverview;

function open(ws: ReviewWorkspace) {
	api.workspace.mockResolvedValue(ws);
	const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	render(<QueryClientProvider client={qc}><ReviewWorkspaceSheet cardId="card1" overview={overview} onClose={vi.fn()} /></QueryClientProvider>);
}

beforeEach(() => api.clarifications.mockResolvedValue({ cardId: "card1", clarifications: [] }));
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe("frozen revision content", () => {
	it("shows the subject-level values, missing subjects, overall result and attendance from the snapshot", async () => {
		open(workspace());
		const frozen = within(await screen.findByLabelText("Frozen content"));
		const maths = within(frozen.getByRole("row", { name: /Mathematics/ }));
		expect(maths.getByText("Mr Bello")).toBeInTheDocument();
		expect(maths.getByText("Test 1: 14 of 15")).toBeInTheDocument();
		expect(maths.getByText("Exam: 55 of 60")).toBeInTheDocument();
		for (const v of ["28", "55", "83", "Excellent", "2 of 30"]) expect(maths.getAllByText(new RegExp(`^${v}$`)).length).toBeGreaterThan(0);
		expect(maths.getByText("A")).toBeInTheDocument();
		const english = within(frozen.getByRole("row", { name: /English/ }));
		expect(english.getByText("Test 1: absent")).toBeInTheDocument();
		expect(frozen.getByText("Not available in this revision: Civic Education")).toBeInTheDocument();
		expect(frozen.getByText("A, Distinction")).toBeInTheDocument();
		expect(frozen.getByText("3 of 30")).toBeInTheDocument();
		expect(frozen.getByText("55 present, 3 absent, 1 late, 1 excused, out of 60 marked")).toBeInTheDocument();
		expect(frozen.getByText(/Read-only copy as it was when this revision was prepared/)).toBeInTheDocument();
	});

	it("shows the snapshot's own pass or fail for each subject and overall, never recalculated", async () => {
		const failing = structuredClone(snapshot) as unknown as { result: { subjects: Record<string, unknown>[]; overallGrade: unknown } };
		failing.result.subjects[0] = { ...failing.result.subjects[0], total: 83, grade: "A", isPass: false };
		failing.result.subjects.push({ classSubjectId: "cs4", subjectName: "Physics", teacher: null, ca: 10, exam: 20, total: 30, grade: "F", remark: null, isPass: true, position: null, outOf: null, parts: [] });
		failing.result.overallGrade = { grade: "A", remark: "Distinction", isPass: false };
		open(workspace({}, failing));
		const frozen = within(await screen.findByLabelText("Frozen content"));
		expect(within(frozen.getByRole("row", { name: /Mathematics/ })).getByText("Fail")).toBeInTheDocument();
		expect(within(frozen.getByRole("row", { name: /Physics/ })).getByText("Pass")).toBeInTheDocument();
		expect(within(frozen.getByRole("row", { name: /English/ })).getAllByText("Not set").length).toBeGreaterThan(0);
		expect(frozen.getByText("Overall result").nextElementSibling).toHaveTextContent("Fail");
		cleanup();
		open(workspace());
		const ok = within(await screen.findByLabelText("Frozen content"));
		expect(within(ok.getByRole("row", { name: /Mathematics/ })).getByText("Pass")).toBeInTheDocument();
		expect(ok.getByText("Overall result").nextElementSibling).toHaveTextContent("Pass");
	});

	it("is read-only: no input, no button, no editable element inside the frozen content", async () => {
		open(workspace());
		const frozen = await screen.findByLabelText("Frozen content");
		expect(within(frozen).queryAllByRole("textbox")).toHaveLength(0);
		expect(within(frozen).queryAllByRole("spinbutton")).toHaveLength(0);
		expect(within(frozen).queryAllByRole("combobox")).toHaveLength(0);
		expect(within(frozen).queryAllByRole("button")).toHaveLength(0);
		expect(frozen.querySelectorAll("input, textarea, select, [contenteditable]")).toHaveLength(0);
	});

	it("says so instead of guessing when the snapshot cannot be read", async () => {
		open(workspace({}, { version: 1 }));
		expect(await screen.findByText(/frozen content of this revision could not be read/)).toBeInTheDocument();
		expect(screen.queryByLabelText("Frozen content")).toBeNull();
	});

	it("readSnapshot tolerates missing fields without inventing values", () => {
		expect(readSnapshot(null)).toBeNull();
		expect(readSnapshot("x")).toBeNull();
		const c = readSnapshot({ result: { subjects: [{ subjectName: "Art" }, 7], totalScore: "9" } })!;
		expect(c.totals.overallIsPass).toBeNull();
		expect(c.subjects).toEqual([{ subjectName: "Art", teacher: null, parts: [], ca: null, exam: null, total: null, grade: null, remark: null, isPass: null, position: null, outOf: null }]);
		expect(c.totals.totalScore).toBeNull();
		expect(c.attendance).toBeNull();
	});
});

describe("approval evidence", () => {
	it("shows who approved and when, beside the clear boolean state", async () => {
		open(workspace());
		const evidence = within(await screen.findByRole("list", { name: "Approval evidence" }));
		expect(evidence.getByText(/Approved by Mrs Eze, /)).toBeInTheDocument();
		expect(evidence.getByText(new RegExp(new Date("2026-12-18T10:30:00Z").toLocaleString().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))).toBeInTheDocument();
		expect(screen.getByText("Approved and in effect")).toBeInTheDocument();
	});

	it("shows no evidence list when no approval is in effect, and an unnamed approver plainly", async () => {
		open(workspace({ workflow: { status: "under_review", attention: [], reviewer: null, assignments: [], approvalEffective: false, approvals: [] } }));
		expect(await screen.findByText("No approval in effect")).toBeInTheDocument();
		expect(screen.queryByRole("list", { name: "Approval evidence" })).toBeNull();
		cleanup();
		open(workspace({ workflow: { status: "approved", attention: [], reviewer: null, assignments: [], approvalEffective: true, approvals: [{ actionId: "ap2", by: null, at: "2026-12-18T10:30:00Z" }] } }));
		expect(await screen.findByText(/Approved by Unnamed, /)).toBeInTheDocument();
	});
});
