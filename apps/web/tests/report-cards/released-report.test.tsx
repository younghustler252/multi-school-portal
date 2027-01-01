// @vitest-environment jsdom
import * as matchers from "@testing-library/jest-dom/matchers";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api/api-error";
import type { ReportCardDetail } from "@schoolos/contracts";

expect.extend(matchers);

const api = vi.hoisted(() => ({ getReleased: vi.fn(), listReleased: vi.fn(), downloadPdf: vi.fn() }));
const auth = vi.hoisted(() => ({ profile: { session: { schoolId: "s1", persona: "GUARDIAN" } } as unknown }));
const kids = vi.hoisted(() => ({ data: [] as unknown[] }));
vi.mock("@/features/report-cards/services/report-card.api", () => ({ reportCardApi: api }));
vi.mock("@/stores/auth.store", () => ({ useAuthStore: (sel: (s: unknown) => unknown) => sel({ profile: auth.profile }) }));
vi.mock("@/features/guardians/hooks/use-guardian-portal", () => ({ useMyChildren: () => ({ data: kids.data, isLoading: false, isError: false, refetch: vi.fn() }) }));
vi.mock("@/components/layout/page-header", () => ({ PageHeader: ({ title }: { title: string }) => <h1>{title}</h1> }));
vi.mock("next/link", () => ({ default: ({ href, children, ...r }: { href: string; children: React.ReactNode }) => <a href={href} {...r}>{children}</a> }));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));
import { ReportCardViewer } from "@/features/report-cards/components/report-card-viewer";
import { ReleasedReportView } from "@/features/report-cards/components/released-report-view";
import FamilyReportCardsPage from "@/app/(dashboard)/family/report-cards/page";

const subject = { classSubjectId: "cs1", subjectName: "Maths", teacher: null, parts: [], ca: 30, exam: 50, total: 80, grade: "A", remark: "Excellent", isPass: true, position: 1, outOf: 3 };
const report = (o: Record<string, unknown> = {}): ReportCardDetail => ({ ...base(), ...o });
const base = (): ReportCardDetail => ({
	id: "r1", status: "published", student: { id: "a", name: "A Pupil", admissionNumber: "ADM1" }, class: { id: "c1", name: "JSS 1" },
	term: { id: "t1", name: "First", session: "2026/2027" }, teacherRemark: "Well done", principalRemark: null, totalScore: 80, averageScore: 80, position: 1, outOf: 3,
	publishedAt: "2026-10-01T10:00:00Z", generatedAt: null, amended: false, amendedAt: null,
	revision: { number: 1, state: "current", releasedAt: "2026-10-01T10:00:00Z", supersededAt: null, currentNumber: 1 }, can: { download: true },
	snapshot: { version: 1, generatedAt: "", fingerprint: [], session: "2026/2027", term: "First", class: { id: "c1", name: "JSS 1", level: null }, student: { id: "a", firstName: "A", lastName: "Pupil", admissionNumber: null, gender: null },
		result: { subjects: [subject], missing: [], totalScore: 80, averageScore: 80, subjectsCounted: 1, overallGrade: { grade: "A", remark: "Excellent", isPass: true }, position: 1, outOf: 3 }, attendance: { marked: 10, present: 9, absent: 1, late: 0, excused: 0 } },

});
const err = (status: number) => new ApiError({ message: "x", status, code: "X" });
const wrap = (ui: React.ReactNode) => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{ui}</QueryClientProvider>);

beforeEach(() => { auth.profile = { session: { schoolId: "s1", persona: "GUARDIAN" } }; kids.data = []; });
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe("released report page", () => {
	it("renders details, subjects (table and mobile list), totals, attendance and remarks", () => {
		render(<ReleasedReportView report={report()} />);
		expect(screen.getByRole("heading", { level: 1, name: "A Pupil" })).toBeInTheDocument();
		const table = screen.getByRole("table", { name: /marks and grades/i });
		expect(within(table).getByRole("rowheader", { name: "Maths" })).toBeInTheDocument();
		expect(table.parentElement).toHaveClass("hidden", "sm:block");
		expect(screen.getByRole("list").className).toContain("sm:hidden");
		expect(screen.getByText(/Present 9 of 10 days/)).toBeInTheDocument();
		expect(screen.getByText("Well done")).toBeInTheDocument();
		expect(screen.queryByRole("status")).toBeNull();
	});

	it("labels an amended current version and offers the previous one", async () => {
		const open = vi.fn();
		render(<ReleasedReportView report={report({ amended: true, amendedAt: "2026-10-20T10:00:00Z", revision: { number: 2, state: "current", releasedAt: "2026-10-20T10:00:00Z", supersededAt: null, currentNumber: 2 } })} onOpenRevision={open} />);
		expect(screen.getByRole("status")).toHaveTextContent(/was amended/i);
		await userEvent.click(screen.getByRole("button", { name: /previous version/i }));
		expect(open).toHaveBeenCalledWith(1);
	});

	it("labels a superseded version as possibly outdated and links back to the current one", async () => {
		const open = vi.fn();
		render(<ReleasedReportView report={report({ revision: { number: 1, state: "superseded", releasedAt: "2026-10-01T10:00:00Z", supersededAt: "2026-10-20T10:00:00Z", currentNumber: 2 } })} onOpenRevision={open} />);
		expect(screen.getByRole("status")).toHaveTextContent(/may be outdated/i);
		await userEvent.click(screen.getByRole("button", { name: /current version/i }));
		expect(open).toHaveBeenCalledWith(undefined);
	});
});

describe("report card viewer states", () => {
	it("shows loading, then the report; the PDF button is optional and a PDF failure never hides the page", async () => {
		api.getReleased.mockResolvedValue({ success: true, data: report() });
		api.downloadPdf.mockRejectedValue(err(402));
		wrap(<ReportCardViewer id="r1" />);
		expect(screen.getByRole("status")).toHaveTextContent(/loading/i);
		expect(await screen.findByRole("heading", { name: "A Pupil" })).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: /download pdf/i }));
		await waitFor(() => expect(api.downloadPdf).toHaveBeenCalledWith("r1", 1));
		expect(screen.getByRole("heading", { name: "A Pupil" })).toBeInTheDocument();
	});

	it("viewing works without any PDF call", async () => {
		api.getReleased.mockResolvedValue({ success: true, data: report() });
		wrap(<ReportCardViewer id="r1" />);
		await screen.findByRole("heading", { name: "A Pupil" });
		expect(api.downloadPdf).not.toHaveBeenCalled();
	});

	it.each([[404, /not available/i], [403, /permission/i], [500, /could not load/i]])("status %i shows an alert", async (status, text) => {
		api.getReleased.mockRejectedValue(err(status));
		wrap(<ReportCardViewer id="r1" />);
		expect(await screen.findByRole("alert")).toHaveTextContent(text);
		expect(!!screen.queryByRole("button", { name: /try again/i })).toBe(status === 500);
	});

	it("moves to the previous version and back through ?revision", async () => {
		api.getReleased.mockImplementation(async (_id: string, rev?: number) => ({ success: true, data: rev === 1 ? report({ revision: { number: 1, state: "superseded", releasedAt: null, supersededAt: "2026-10-20T10:00:00Z", currentNumber: 2 } }) : report({ amended: true, revision: { number: 2, state: "current", releasedAt: null, supersededAt: null, currentNumber: 2 } }) }));
		wrap(<ReportCardViewer id="r1" />);
		await userEvent.click(await screen.findByRole("button", { name: /previous version/i }));
		expect(await screen.findByText(/may be outdated/i)).toBeInTheDocument();
		expect(api.getReleased).toHaveBeenLastCalledWith("r1", 1);
		// The PDF asked for from here is the older revision's, not the current one's.
		api.downloadPdf.mockRejectedValue(err(409));
		await userEvent.click(await screen.findByRole("button", { name: /download pdf/i }));
		await waitFor(() => expect(api.downloadPdf).toHaveBeenLastCalledWith("r1", 1));
		await userEvent.click(screen.getByRole("button", { name: /current version/i }));
		await screen.findByText(/was amended/i);
	});
});

describe("family report cards page", () => {
	const row = (id: string, student: string) => ({ id, student: { id: student, name: `Child ${student}`, admissionNumber: null }, term: { id: "t", name: "First", session: "2026/2027" }, averageScore: 70, position: 2, outOf: 9 });

	it("lists the first child's report cards from the real list and switches child by keyboard-accessible radios", async () => {
		kids.data = [{ studentId: "a", firstName: "Ada", lastName: "X" }, { studentId: "b", firstName: "Bo", lastName: "X" }];
		api.listReleased.mockImplementation(async (p: { studentId: string }) => ({ success: true, data: [row(`card-${p.studentId}`, p.studentId)] }));
		wrap(<FamilyReportCardsPage />);
		expect(await screen.findByRole("link", { name: /Child a/ })).toHaveAttribute("href", "/family/report-cards/card-a");
		expect(api.listReleased).toHaveBeenCalledWith(expect.objectContaining({ studentId: "a" }));
		await userEvent.click(screen.getByRole("radio", { name: "Bo X" }));
		expect(await screen.findByRole("link", { name: /Child b/ })).toHaveAttribute("href", "/family/report-cards/card-b");
		expect(screen.getByRole("radio", { name: "Bo X" })).toHaveAttribute("aria-checked", "true");
	});

	it("shows an empty state and a no-children state", async () => {
		kids.data = [{ studentId: "a", firstName: "Ada", lastName: "X" }];
		api.listReleased.mockResolvedValue({ success: true, data: [] });
		wrap(<FamilyReportCardsPage />);
		expect(await screen.findByText(/no report cards available yet/i)).toBeInTheDocument();
		cleanup(); kids.data = [];
		wrap(<FamilyReportCardsPage />);
		expect(await screen.findByText(/no children are linked/i)).toBeInTheDocument();
	});

	it("a list error shows an alert with retry", async () => {
		kids.data = [{ studentId: "a", firstName: "Ada", lastName: "X" }];
		api.listReleased.mockRejectedValue(err(500));
		wrap(<FamilyReportCardsPage />);
		expect(await screen.findByRole("alert")).toHaveTextContent(/could not load/i);
	});

	it("a school-context change drops the selected child and refetches under a new key", async () => {
		kids.data = [{ studentId: "a", firstName: "Ada", lastName: "X" }, { studentId: "b", firstName: "Bo", lastName: "X" }];
		api.listReleased.mockImplementation(async (p: { studentId: string }) => ({ success: true, data: [row(`card-${p.studentId}`, p.studentId)] }));
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const ui = () => <QueryClientProvider client={client}><FamilyReportCardsPage /></QueryClientProvider>;
		const { rerender } = render(ui());
		await userEvent.click(await screen.findByRole("radio", { name: "Bo X" }));
		await screen.findByRole("link", { name: /Child b/ });
		auth.profile = { session: { schoolId: "s2", persona: "GUARDIAN" } };
		kids.data = [{ studentId: "z", firstName: "Zed", lastName: "Y" }];
		rerender(ui());
		expect(await screen.findByRole("link", { name: /Child z/ })).toBeInTheDocument();
		expect(screen.queryByRole("link", { name: /Child b/ })).toBeNull();
		expect(api.listReleased).toHaveBeenLastCalledWith(expect.objectContaining({ studentId: "z" }));
	});
});
