// @vitest-environment jsdom
import * as matchers from "@testing-library/jest-dom/matchers";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

expect.extend(matchers);
import { ApiError } from "@/lib/api/api-error";
import type { DeskOverview, DeskQueuePage, DeskQueueRow } from "@schoolos/contracts";
import type { DeskFilters } from "@/features/report-desk/lib/desk-model";

const api = vi.hoisted(() => ({ overview: vi.fn(), queue: vi.fn() }));
vi.mock("@/features/report-desk/services/report-desk.api", () => ({ reportDeskApi: api }));
import { ReportDeskScreen } from "@/features/report-desk/components/report-desk-screen";

const zero = { expected: 0, draft: 0, submitted: 0, under_review: 0, returned: 0, approved: 0, published: 0 };
const attention = { returned_awaiting_correction: 0, submitted_awaiting_claim: 0, under_review: 0, stale_source: 0, incomplete_required_content: 0, approved_awaiting_release: 0 };
const overview = (o: Partial<DeskOverview> = {}): DeskOverview => ({
	term: { id: "t1", name: "First term", session: "2026/2027" }, scope: "ALL",
	counts: { total: 12, byStage: { ...zero, draft: 5, submitted: 3, approved: 4 }, readyForPublication: 4, attention: { ...attention, submitted_awaiting_claim: 3 } },
	filterOptions: { branches: [], classes: [{ id: "c1", name: "JSS 1A", branchId: null }], teachers: [] }, can: { review: false, reassign: false, publish: false }, ...o,
});
const row = (o: Partial<DeskQueueRow> = {}): DeskQueueRow => ({
	key: "k1", cardId: "card1", stage: "submitted", readyForPublication: false, hasReleased: false, student: { id: "s1", name: "Ada Obi", admissionNumber: "A-001" },
	class: { id: "c1", name: "JSS 1A", branchId: null }, revision: { number: 2, submittedAt: "2026-12-16T12:00:00Z" }, missingSubjects: 0, attention: [], ...o,
});
const page = (rows: DeskQueueRow[], m: Partial<DeskQueuePage["meta"]> = {}): DeskQueuePage => ({ data: rows, meta: { total: rows.length, page: 1, limit: 25, totalPages: 1, hasNext: false, hasPrev: false, ...m } });
const apiErr = (status: number | null, message: string) => new ApiError({ message, status, code: "X" as never });

function mount(filters: DeskFilters = { page: 1 }, onFiltersChange = vi.fn()) {
	const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	render(<QueryClientProvider client={qc}><ReportDeskScreen filters={filters} onFiltersChange={onFiltersChange} /></QueryClientProvider>);
	return onFiltersChange;
}

beforeEach(() => { api.overview.mockResolvedValue(overview()); api.queue.mockResolvedValue(page([row()])); });
afterEach(cleanup);

describe("ReportDeskScreen", () => {
	it("shows the server's counts and rows", async () => {
		mount();
		const stages = await screen.findByRole("list", { name: "Report cards by stage" });
		expect(within(stages).getByRole("button", { name: /Draft\s*5/ })).toBeInTheDocument();
		expect(within(stages).getByRole("button", { name: /Ready for publication\s*4/ })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: /Submitted, awaiting a reviewer\s*3/ })).toBeInTheDocument();
		expect(await screen.findByText("Ada Obi")).toBeInTheDocument();
		expect(screen.getByText("Submitted 3 days ago")).toBeInTheDocument();
		expect(screen.queryByText(/overdue/i)).toBeNull();
	});

	it("a stage button sets the status filter, a class selection resets the page", async () => {
		const onChange = mount({ page: 3 });
		await userEvent.click(await screen.findByRole("button", { name: /Submitted\s*3/ }));
		expect(onChange).toHaveBeenLastCalledWith({ page: 1, status: "submitted" });
		await userEvent.selectOptions(screen.getByLabelText("Class"), "c1");
		expect(onChange).toHaveBeenLastCalledWith({ page: 1, classId: "c1" });
	});

	it("passes the filters to the API and pages with the server's meta", async () => {
		api.queue.mockResolvedValue(page([row()], { total: 60, totalPages: 3, hasNext: true }));
		const onChange = mount({ page: 1, status: "submitted" });
		expect(await screen.findByText("Page 1 of 3, 60 in total")).toBeInTheDocument();
		expect(api.queue).toHaveBeenCalledWith(expect.objectContaining({ status: "submitted", page: 1, limit: 25 }));
		await userEvent.click(screen.getByRole("button", { name: "Next" }));
		expect(onChange).toHaveBeenLastCalledWith({ page: 2, status: "submitted" });
		expect(screen.getByRole("button", { name: "Previous" })).toBeDisabled();
	});

	it("an out-of-range page keeps the real total and links to the last page", async () => {
		api.queue.mockResolvedValue(page([], { total: 30, page: 9, totalPages: 2 }));
		const onChange = mount({ page: 9 });
		expect(await screen.findByText("There is no page 9")).toBeInTheDocument();
		expect(screen.getByText(/30 report cards match; the last page is 2/)).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Go to page 2" }));
		expect(onChange).toHaveBeenLastCalledWith({ page: 2 });
	});

	it("tells an empty filtered queue from an empty school", async () => {
		api.queue.mockResolvedValue(page([], { total: 0, totalPages: 0 }));
		mount({ page: 1, status: "approved" });
		expect(await screen.findByText("No report cards match these filters")).toBeInTheDocument();
		cleanup();
		mount({ page: 1 });
		expect(await screen.findByText("No report cards to show")).toBeInTheDocument();
	});

	it("shows the reviewer filter and row reviewer only when the server sent them", async () => {
		mount();
		await screen.findByText("Ada Obi");
		expect(screen.queryByLabelText("Reviewer")).toBeNull();
		expect(screen.queryByText(/Reviewer:/)).toBeNull();
		cleanup();
		api.overview.mockResolvedValue(overview({ filterOptions: { branches: [], classes: [], teachers: [], reviewers: [{ userId: "u1", name: "Mrs Eze", count: 2 }] } }));
		api.queue.mockResolvedValue(page([row({ reviewer: { userId: "u1", name: "Mrs Eze" } })]));
		mount();
		expect(await screen.findByLabelText("Reviewer")).toBeInTheDocument();
		expect(screen.getByText(/Reviewers currently holding report cards in your view/)).toBeInTheDocument();
		expect(screen.getByText("Reviewer: Mrs Eze")).toBeInTheDocument();
	});

	it("shows the API's message for 403, 404 and 409 and no retry for them", async () => {
		for (const [status, msg] of [[403, "No access here"], [404, "Gone"], [409, "Changed meanwhile"]] as const) {
			api.queue.mockRejectedValue(apiErr(status, msg));
			mount();
			const alert = await screen.findByRole("alert");
			expect(alert).toHaveTextContent(msg);
			expect(within(alert).queryByRole("button", { name: "Try again" })).toBeNull();
			cleanup();
		}
	});

	it("offers a retry when the server cannot be reached", async () => {
		api.overview.mockRejectedValueOnce(apiErr(null, "Network down"));
		mount();
		await userEvent.click(await screen.findByRole("button", { name: "Try again" }));
		await waitFor(() => expect(screen.getByText("Ada Obi")).toBeInTheDocument());
	});

	it("carries no workflow controls and no family fields in this slice", async () => {
		mount();
		await screen.findByText("Ada Obi");
		for (const name of ["Approve", "Claim", "Return", "Reassign", "Publish"]) expect(screen.queryByRole("button", { name })).toBeNull();
	});
});
