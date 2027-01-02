// @vitest-environment jsdom
import * as matchers from "@testing-library/jest-dom/matchers";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

expect.extend(matchers);

const api = vi.hoisted(() => ({ sheet: vi.fn(), saveScores: vi.fn(), transition: vi.fn(), reopen: vi.fn(), results: vi.fn() }));
vi.mock("@/features/grades/services/grades-contract.api", () => ({ gradesContractApi: api }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
import { MarkSheetEditor } from "@/features/grades/components/mark-sheet-editor";
import { GradeResults } from "@/features/grades/components/grade-results";

const sheet = (can: Partial<Record<"enter" | "submit" | "approve" | "publish" | "lock" | "reopen", boolean>>) => ({
	id: null, classSubjectId: "cs1", status: "draft", class: { id: "c", name: "JSS 1" }, subject: { id: "s", name: "Maths", code: null },
	teacher: { id: "t", name: "T" }, term: { id: "tm", name: "first", session: null },
	parts: [{ position: 1, name: "CA", kind: "ca", maxScore: 40 }],
	students: [{ student: { id: "st1", name: "Ada", admissionNumber: null }, scores: [{ position: 1, score: null, absent: false }], total: null, grade: null, remark: null, position: null }],
	summary: { students: 1, complete: 0, incomplete: 1 },
	history: { submittedAt: null, approvedAt: null, publishedAt: null, lockedAt: null, reopenedAt: null, reopenReason: null },
	can: { enter: false, submit: false, approve: false, publish: false, lock: false, reopen: false, ...can },
});
const wrap = (node: React.ReactNode) => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{node}</QueryClientProvider>);

beforeEach(() => vi.resetAllMocks());
afterEach(cleanup);

describe("mark sheet", () => {
	it("saves changed scores in the API's shape and blocks workflow steps while unsaved", async () => {
		api.sheet.mockResolvedValue(sheet({ enter: true, submit: true }));
		api.saveScores.mockResolvedValue({ status: "draft", saved: 1, unchanged: 0, skipped: [], summary: { students: 1, complete: 1 } });
		wrap(<MarkSheetEditor classSubjectId="cs1" readOnly={false} onBack={() => {}} />);
		const user = userEvent.setup();
		await user.type(await screen.findByLabelText("CA for Ada"), "31");
		expect(screen.getByRole("button", { name: "Submit for approval" })).toBeDisabled();
		await user.click(screen.getByRole("button", { name: "Save scores" }));
		await waitFor(() => expect(api.saveScores).toHaveBeenCalledWith("cs1", { entries: [{ studentId: "st1", scores: [{ position: 1, score: 31 }] }] }));
	});
	it("offers only what the server's can flags allow", async () => {
		api.sheet.mockResolvedValue(sheet({ approve: true }));
		wrap(<MarkSheetEditor classSubjectId="cs1" readOnly={false} onBack={() => {}} />);
		expect(await screen.findByRole("button", { name: "Approve" })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Publish" })).toBeNull();
		expect(screen.queryByLabelText("CA for Ada")).toBeNull();
	});
	it("never shows unpublished rows to a results viewer", async () => {
		const row = (id: string, status: string, name: string) => ({ id, status, subject: { id, name }, scores: [], total: 1, grade: "A1", position: null, outOf: null });
		api.results.mockResolvedValue({ data: [row("1", "published", "Maths"), row("2", "draft", "Secret")], meta: undefined });
		wrap(<GradeResults studentId="st1" termId="tm" />);
		expect(await screen.findByText("Maths")).toBeInTheDocument();
		expect(screen.queryByText("Secret")).toBeNull();
		expect(api.results).toHaveBeenCalledWith({ studentId: "st1", termId: "tm", limit: 100 });
	});
});
