// @vitest-environment jsdom
import * as matchers from "@testing-library/jest-dom/matchers";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api/api-error";
import type { DeskOverview, DeskQueueRow, ReviewWorkspace } from "@schoolos/contracts";
import { SELF_APPROVAL_NOTICE } from "@/features/report-desk/lib/desk-actions";

expect.extend(matchers);

const api = vi.hoisted(() => ({
	overview: vi.fn(), queue: vi.fn(), workspace: vi.fn(), clarifications: vi.fn(),
	submit: vi.fn(), correct: vi.fn(), recall: vi.fn(), claim: vi.fn(), approve: vi.fn(), return: vi.fn(), returnApproved: vi.fn(), reassign: vi.fn(), clarify: vi.fn(),
}));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("@/features/report-desk/services/report-desk.api", () => ({ reportDeskApi: api }));
vi.mock("@/features/school/hooks/use-sessions", () => ({ useSessions: () => ({ data: undefined }) }));
vi.mock("sonner", () => ({ toast }));
import { ReportDeskScreen } from "@/features/report-desk/components/report-desk-screen";

const zero = { expected: 0, draft: 0, submitted: 0, under_review: 0, returned: 0, approved: 0, published: 0 };
const attention = { returned_awaiting_correction: 0, submitted_awaiting_claim: 0, under_review: 0, stale_source: 0, incomplete_required_content: 0, approved_awaiting_release: 0 };
const overview = (o: Partial<DeskOverview> = {}, can: Partial<DeskOverview["can"]> = {}): DeskOverview => ({
	term: { id: "t1", name: "First term", session: "2026/2027" }, scope: "ALL", counts: { total: 1, byStage: zero, readyForPublication: 0, attention },
	filterOptions: { branches: [], classes: [], teachers: [], reviewers: [{ userId: "u-me", name: "Mr Current", count: 1 }, { userId: "u-eze", name: "Mrs Eze", count: 2 }] },
	can: { review: false, reassign: false, publish: false, ...can }, ...o,
});
const row = (stage: DeskQueueRow["stage"], o: Partial<DeskQueueRow> = {}): DeskQueueRow => ({
	key: "k1", cardId: "card1", stage, readyForPublication: false, hasReleased: false, student: { id: "s1", name: "Ada Obi", admissionNumber: "A-001" },
	class: { id: "c1", name: "JSS 1A", branchId: null }, revision: { number: 1, submittedAt: null }, missingSubjects: 0, attention: [], ...o,
});
const queueOf = (r: DeskQueueRow) => ({ data: [r], meta: { total: 1, page: 1, limit: 25, totalPages: 1, hasNext: false, hasPrev: false } });
const workspace = (status: string | null, can: Partial<ReviewWorkspace["can"]> = {}, o: Partial<ReviewWorkspace> = {}): ReviewWorkspace => ({
	card: { id: "card1", student: { id: "s1", name: "Ada Obi", admissionNumber: "A-001" }, class: { id: "c1", name: "JSS 1A" }, term: { id: "t1", name: "First term", session: "2026/2027" } },
	current: { revisionId: "r1", number: 2, status: status ?? "draft", origin: "generated", basedOnNumber: 1, amendmentReason: null, submittedAt: null, submittedBy: { userId: "u-t", name: "Ms Teacher" },
		content: { snapshot: {}, teacherRemark: "Works hard", principalRemark: null, totalScore: 480, averageScore: 80, position: 3, outOf: 30, missingSubjects: [], incompleteOverride: false, contentHash: null } },
	readiness: { stale: false, staleReason: null, missingSubjects: ["Civic Education"], blockers: [{ code: "X", message: "Civic Education has no score" }], readyForPublication: false },
	workflow: { status, attention: [], reviewer: { userId: "u-me", name: "Mr Current" }, assignments: [], approvalEffective: false, approvals: [] },
	actions: [{ id: "a1", revisionNumber: 2, action: "submit", step: null, actor: { userId: "u-t", name: "Ms Teacher" }, reason: null, fromStatus: "draft", toStatus: "submitted", refersToActionId: null, at: "2026-12-18T10:00:00Z" },
		{ id: "a2", revisionNumber: 1, action: "return", step: null, actor: { userId: "u-me", name: "Mr Current" }, reason: "Fix maths remark", fromStatus: "under_review", toStatus: "returned", refersToActionId: null, at: "2026-12-17T10:00:00Z" }],
	released: { current: { number: 1, releasedAt: "2026-12-01T00:00:00Z" }, history: [] },
	can: { review: true, reassign: false, release: false, ...can }, ...o,
});
const apiErr = (status: number, message: string) => new ApiError({ message, status, code: "X" as never });

function mount(opts: { row?: DeskQueueRow; ov?: DeskOverview; card?: string | null } = {}) {
	api.overview.mockResolvedValue(opts.ov ?? overview());
	api.queue.mockResolvedValue(queueOf(opts.row ?? row("draft")));
	const onSelectCard = vi.fn();
	const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	render(<QueryClientProvider client={qc}><ReportDeskScreen filters={{ page: 1 }} onFiltersChange={vi.fn()} selectedCard={opts.card ?? null} onSelectCard={onSelectCard} /></QueryClientProvider>);
	return { onSelectCard };
}

beforeEach(() => {
	for (const k of ["submit", "correct", "recall", "claim", "approve", "return", "returnApproved", "reassign", "clarify"] as const) api[k].mockResolvedValue({ cardId: "card1", revisionId: "r1" });
	api.clarifications.mockResolvedValue({ cardId: "card1", clarifications: [] });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe("row actions", () => {
	it("offers what the stage allows and calls the matching route", async () => {
		mount({ row: row("draft") });
		await userEvent.click(await screen.findByRole("button", { name: "Submit for review: Ada Obi" }));
		await waitFor(() => expect(api.submit).toHaveBeenCalledWith("card1"));
		expect(toast.success).toHaveBeenCalledWith("Submitted for review.");
		expect(screen.queryByRole("button", { name: /Recall/ })).toBeNull();
	});

	it.each([
		["submitted", "Recall: Ada Obi", "recall"], ["returned", "Open correction: Ada Obi", "correct"],
	] as const)("%s offers %s", async (stage, name, method) => {
		mount({ row: row(stage) });
		await userEvent.click(await screen.findByRole("button", { name }));
		await waitFor(() => expect(api[method]).toHaveBeenCalledWith("card1"));
	});

	it("offers nothing for stages with no row action and nothing without a card", async () => {
		mount({ row: row("approved") });
		await screen.findByText("Ada Obi");
		expect(screen.queryAllByRole("button", { name: /Ada Obi/ })).toHaveLength(0);
		cleanup();
		mount({ row: row("expected", { cardId: null }) });
		await screen.findByText("Ada Obi");
		expect(screen.queryAllByRole("button", { name: /Ada Obi/ })).toHaveLength(0);
	});

	it("shows a refusal as the server's message, not as success, and reads the Desk again", async () => {
		for (const [status, msg] of [[403, "You are not the class teacher"], [409, "Already submitted"]] as const) {
			api.submit.mockRejectedValueOnce(apiErr(status, msg));
			mount({ row: row("draft") });
			await userEvent.click(await screen.findByRole("button", { name: "Submit for review: Ada Obi" }));
			await waitFor(() => expect(toast.error).toHaveBeenLastCalledWith(msg));
			expect(toast.success).not.toHaveBeenCalled();
			await waitFor(() => expect(api.overview.mock.calls.length).toBeGreaterThan(1));
			cleanup(); api.overview.mockClear();
		}
	});

	it("sends a clarification: required text, limit, then the route", async () => {
		mount({ row: row("submitted") });
		await userEvent.click(await screen.findByRole("button", { name: "Send clarification for Ada Obi" }));
		const dialog = await screen.findByRole("dialog");
		const send = within(dialog).getByRole("button", { name: "Send" });
		expect(send).toBeDisabled();
		const box = within(dialog).getByLabelText("Message");
		expect(box).toHaveAttribute("maxlength", "2000");
		await userEvent.type(box, "  Is the maths score final?  ");
		await userEvent.click(send);
		await waitFor(() => expect(api.clarify).toHaveBeenCalledWith("card1", { message: "Is the maths score final?" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	});

	it("opens the review only when the server says the caller can review", async () => {
		const first = mount({ row: row("submitted") });
		await screen.findByText("Ada Obi");
		expect(screen.queryByRole("button", { name: /Open review/ })).toBeNull();
		cleanup();
		api.overview.mockClear();
		const second = mount({ row: row("submitted"), ov: overview({}, { review: true }) });
		await userEvent.click(await screen.findByRole("button", { name: "Open review for Ada Obi" }));
		expect(second.onSelectCard).toHaveBeenCalledWith("card1");
		expect(first.onSelectCard).not.toHaveBeenCalled();
	});
});

describe("review workspace", () => {
	const open = (ws: ReviewWorkspace, ov = overview({}, { review: true, reassign: ws.can.reassign })) => {
		api.workspace.mockResolvedValue(ws);
		return mount({ row: row("under_review"), ov, card: "card1" });
	};
	const sheet = async () => within(await screen.findByRole("dialog"));

	it("renders context, content, readiness, workflow, history and released versions from the server", async () => {
		open(workspace("under_review"));
		const s = await sheet();
		expect(await s.findByText("Ada Obi")).toBeInTheDocument();
		expect(s.getByText("Works hard")).toBeInTheDocument();
		expect(s.getByText("Civic Education has no score")).toBeInTheDocument();
		expect(s.getByText(/Missing required subjects: Civic Education/)).toBeInTheDocument();
		expect(s.getByText("Mr Current")).toBeInTheDocument();
		expect(s.getByText("Fix maths remark")).toBeInTheDocument();
		expect(s.getByText("Revision 1 is the version families see.")).toBeInTheDocument();
		expect(s.getByText(/Revision 2/)).toBeInTheDocument();
		expect(s.queryByText(/overdue/i)).toBeNull();
		expect(api.workspace).toHaveBeenCalledWith("card1");
	});

	it.each([
		["submitted", { review: true }, ["Claim for review", "Return with reason"], ["Approve", "Reassign reviewer", "Return approved report card"]],
		["under_review", { review: true }, ["Approve", "Return with reason"], ["Claim for review", "Reassign reviewer"]],
		["under_review", { review: true, reassign: true }, ["Approve", "Return with reason", "Reassign reviewer"], ["Claim for review"]],
		["approved", { review: true }, ["Return approved report card"], ["Approve", "Claim for review", "Return with reason"]],
		["returned", { review: true }, [], ["Approve", "Claim for review", "Return with reason", "Reassign reviewer"]],
		["under_review", { review: false, reassign: false }, [], ["Approve", "Claim for review", "Return with reason", "Reassign reviewer"]],
	] as const)("at %s with %j shows exactly the right controls", async (status, can, shown, hidden) => {
		open(workspace(status, can));
		const s = await sheet();
		await s.findByText("Works hard");
		for (const name of shown) expect(s.getByRole("button", { name })).toBeInTheDocument();
		for (const name of hidden) expect(s.queryByRole("button", { name })).toBeNull();
		if (shown.length === 0) expect(s.getByText(/nothing for you to do/i)).toBeInTheDocument();
	});

	it("claims and approves, and shows the audit notice when the server reports a self-approval", async () => {
		api.approve.mockResolvedValueOnce({ cardId: "card1", revisionId: "r1", selfApproval: true });
		open(workspace("under_review"));
		const s = await sheet();
		await userEvent.click(await s.findByRole("button", { name: "Approve" }));
		await waitFor(() => expect(api.approve).toHaveBeenCalledWith("card1"));
		expect(await s.findByText(SELF_APPROVAL_NOTICE)).toBeInTheDocument();
		cleanup();
		api.approve.mockResolvedValueOnce({ cardId: "card1", revisionId: "r1", selfApproval: false });
		open(workspace("under_review"));
		await userEvent.click(await (await sheet()).findByRole("button", { name: "Approve" }));
		await waitFor(() => expect(toast.success).toHaveBeenLastCalledWith("Approved."));
		expect(screen.queryByText(SELF_APPROVAL_NOTICE)).toBeNull();
		cleanup();
		open(workspace("submitted"));
		await userEvent.click(await (await sheet()).findByRole("button", { name: "Claim for review" }));
		await waitFor(() => expect(api.claim).toHaveBeenCalledWith("card1"));
	});

	it("an approve refused by the server shows its message in the sheet", async () => {
		api.approve.mockRejectedValueOnce(apiErr(403, "Only the reviewer who claimed it can approve"));
		open(workspace("under_review"));
		await userEvent.click(await (await sheet()).findByRole("button", { name: "Approve" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("Only the reviewer who claimed it can approve");
		expect(toast.success).not.toHaveBeenCalled();
	});

	it("return needs a reason, trims it, enforces 500 characters and keeps the dialog open on a server refusal", async () => {
		api.return.mockRejectedValueOnce(apiErr(409, "It was already returned"));
		open(workspace("under_review"));
		await userEvent.click(await (await sheet()).findByRole("button", { name: "Return with reason" }));
		const dialogs = await screen.findAllByRole("dialog");
		const d = within(dialogs[dialogs.length - 1]);
		const confirm = d.getByRole("button", { name: "Return" });
		expect(confirm).toBeDisabled();
		const box = d.getByLabelText("Reason for returning");
		expect(box).toHaveAttribute("maxlength", "500");
		await userEvent.type(box, "   ");
		expect(confirm).toBeDisabled();
		await userEvent.type(box, " Maths remark is missing ");
		await userEvent.click(confirm);
		expect(await d.findByRole("alert")).toHaveTextContent("It was already returned");
		expect(api.return).toHaveBeenCalledWith("card1", { reason: "Maths remark is missing" });
		await userEvent.click(confirm);
		await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Returned for correction."));
		expect(api.return).toHaveBeenCalledTimes(2);
	});

	it("returns an approved report card with a mandatory reason", async () => {
		open(workspace("approved"));
		await userEvent.click(await (await sheet()).findByRole("button", { name: "Return approved report card" }));
		const dialogs = await screen.findAllByRole("dialog");
		const d = within(dialogs[dialogs.length - 1]);
		expect(d.getByRole("button", { name: "Return" })).toBeDisabled();
		await userEvent.type(d.getByLabelText("Reason for returning"), "Scores corrected");
		await userEvent.click(d.getByRole("button", { name: "Return" }));
		await waitFor(() => expect(api.returnApproved).toHaveBeenCalledWith("card1", { reason: "Scores corrected" }));
	});

	it("reassignment lists only the overview's reviewers, says so, and shows the server's 422", async () => {
		api.reassign.mockRejectedValueOnce(apiErr(422, "That person cannot review report cards"));
		open(workspace("under_review", { review: true, reassign: true }));
		await userEvent.click(await (await sheet()).findByRole("button", { name: "Reassign reviewer" }));
		const dialogs = await screen.findAllByRole("dialog");
		const d = within(dialogs[dialogs.length - 1]);
		const picker = d.getByLabelText("New reviewer");
		expect(within(picker).getAllByRole("option").map(o => o.textContent)).toEqual(["Choose a reviewer", "Mrs Eze (2 in progress)"]);
		expect(d.getByText(/Only reviewers who currently hold report cards in the scope you are viewing are listed/)).toBeInTheDocument();
		const confirm = d.getByRole("button", { name: "Reassign" });
		await userEvent.type(d.getByLabelText("Reason for reassigning"), "Covering leave");
		expect(confirm).toBeDisabled();
		await userEvent.selectOptions(picker, "u-eze");
		await userEvent.click(confirm);
		expect(await d.findByRole("alert")).toHaveTextContent("That person cannot review report cards");
		expect(api.reassign).toHaveBeenCalledWith("card1", { reviewerUserId: "u-eze", reason: "Covering leave" });
	});

	it("with no reviewers to choose from, reassignment says it is unavailable and offers no target", async () => {
		open(workspace("under_review", { review: true, reassign: true }), overview({ filterOptions: { branches: [], classes: [], teachers: [], reviewers: [{ userId: "u-me", name: "Mr Current", count: 1 }] } }, { review: true, reassign: true }));
		await userEvent.click(await (await sheet()).findByRole("button", { name: "Reassign reviewer" }));
		expect(await screen.findByText("No reviewers to choose from")).toBeInTheDocument();
		expect(screen.queryByLabelText("New reviewer")).toBeNull();
		expect(api.reassign).not.toHaveBeenCalled();
	});

	it("lists clarifications and lets a reviewer add one", async () => {
		api.clarifications.mockResolvedValue({ cardId: "card1", clarifications: [{ id: "c1", revisionId: "r1", revisionNumber: 2, authorId: "u-t", message: "Maths is final", createdAt: "2026-12-18T11:00:00Z" }] });
		open(workspace("under_review"));
		const s = await sheet();
		expect(await s.findByText("Maths is final")).toBeInTheDocument();
		await userEvent.click(s.getByRole("button", { name: "Send clarification" }));
		const dialogs = await screen.findAllByRole("dialog");
		const d = within(dialogs[dialogs.length - 1]);
		await userEvent.type(d.getByLabelText("Message"), "Please confirm English");
		await userEvent.click(d.getByRole("button", { name: "Send" }));
		await waitFor(() => expect(api.clarify).toHaveBeenCalledWith("card1", { message: "Please confirm English" }));
	});

	it.each([[403, "forbidden", "You may not open this review"], [404, "not_found", "That report card is outside your view"]] as const)("a %s on the workspace is shown cleanly with no actions", async (status, kind, msg) => {
		api.workspace.mockRejectedValue(apiErr(status, msg));
		mount({ row: row("under_review"), ov: overview({}, { review: true }), card: "card1" });
		const alert = await within(await screen.findByRole("dialog")).findByRole("alert");
		expect(alert).toHaveAttribute("data-kind", kind);
		expect(alert).toHaveTextContent(msg);
		expect(within(await screen.findByRole("dialog")).queryByRole("button", { name: /Approve|Claim|Return/ })).toBeNull();
	});
});
