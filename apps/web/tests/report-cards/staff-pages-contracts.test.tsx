// @vitest-environment jsdom
import * as matchers from "@testing-library/jest-dom/matchers";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DESK_ROUTES } from "@schoolos/contracts";

expect.extend(matchers);

/* ---- 1. Every endpoint a staff Report Cards client can call exists in the API route table ---- */
const ROOT = join(__dirname, "../..");
const API_ROUTES = join(ROOT, "../api/src/modules/report-cards/routes");
const norm = (p: string) => p.replace(/\$\{[^}]*\}/g, ":p").replace(/:[A-Za-z]+/g, ":p").replace(/\/+$/, "") || "/";

function apiTable(): Set<string> {
	const out = new Set<string>();
	const read = (file: string, prefix: string) => {
		for (const m of readFileSync(join(API_ROUTES, file), "utf8").matchAll(/router\.(get|post|put|delete)\(\s*"([^"]*)"/g)) out.add(`${m[1].toUpperCase()} ${norm(`/report-cards${prefix}${m[2] === "/" ? "" : m[2]}`)}`);
	};
	read("report-card.routes.ts", ""); read("report-export.routes.ts", "/exports"); read("template-assignments.routes.ts", "/template-assignments");
	return out;
}
function clientCalls(file: string): string[] {
	const src = readFileSync(join(ROOT, file), "utf8");
	return [...src.matchAll(/API\.(get|post|put|delete|downloadFile)(?:<[^>]*(?:<[^>]*>)?[^>]*>)?\(\s*([`"])([^`"]+)\2/g)].map((m) => `${m[1] === "downloadFile" ? "GET" : m[1].toUpperCase()} ${norm(m[3].split("?")[0].replace(/\$\{revisionQuery[^}]*\}/, ""))}`);
}

describe("staff Report Cards clients only call routes the API registers", () => {
	const table = apiTable();
	it("the route table was read", () => { expect(table.size).toBeGreaterThan(30); expect(table.has("POST /report-cards/generate")).toBe(true); });
	for (const file of ["src/features/report-cards/services/report-card.api.ts", "src/features/report-cards/services/report-export.api.ts"]) {
		it(`${file}`, () => {
			const calls = clientCalls(file);
			expect(calls.length).toBeGreaterThan(3);
			for (const c of calls) expect(table.has(c), `${c} is not an API route`).toBe(true);
		});
	}
	it("Report desk routes exist", () => {
		for (const [m, u] of [["GET", DESK_ROUTES.overview], ["GET", DESK_ROUTES.queue], ["GET", DESK_ROUTES.workspace(":id")], ["POST", DESK_ROUTES.action(":id", "approve")], ["POST", DESK_ROUTES.action(":id", "return-approved")]] as const) expect(table.has(`${m} ${norm(u)}`), u).toBe(true);
	});
	it("the removed legacy client methods are gone and no source under src/ names a legacy path", () => {
		const walk = (d: string): string[] => readdirSync(d).flatMap((f) => { const p = join(d, f); return statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx)$/.test(f) ? [p] : []; });
		const legacy = [/\/report-cards\/bulk/, /bulk-status/, /\/report-cards\/\$\{[^}]*\}\/send/, /API\.post\(\s*"\/report-cards"\s*[,)]/, /API\.put\(\s*`\/report-cards\/\$\{[^}]*\}`/];
		for (const f of walk(join(ROOT, "src"))) { const s = readFileSync(f, "utf8"); for (const re of legacy) expect(re.test(s), `${f} matches ${re}`).toBe(false); }
	});
});

/* ---- 2. The two reachable staff pages send only contract payloads ---- */
const h = vi.hoisted(() => ({
	can: new Set(["report_cards.generate", "report_cards.publish", "report_cards.principal_remark"]),
	listForClass: vi.fn(), getReleased: vi.fn(), classesCalls: [] as boolean[], myCalls: [] as boolean[], generate: vi.fn(), publish: vi.fn(), saveRemarks: vi.fn(), toastOk: vi.fn(), toastErr: vi.fn(),
}));
vi.mock("@/lib/use-access", () => ({ useAccess: () => ({ can: (k: string) => h.can.has(k) || k === "report_cards.view", scopeOf: () => "ALL", branchChoices: () => [] }) }));
vi.mock("@/features/school/hooks/use-sessions", () => ({ useCurrentSession: () => ({ data: { currentTerm: { id: "t1" } } }) }));
vi.mock("@/features/classes/hooks/use-classes", () => ({ useClasses: (_t?: string, enabled = true) => { h.classesCalls.push(enabled); return { data: enabled ? [{ id: "c1", name: "JSS 1" }] : undefined }; } }));
vi.mock("@/features/staff/hooks/use-my-classes", () => ({ useMyClasses: (enabled = true) => { h.myCalls.push(enabled); return { data: enabled ? { classesAsClassTeacher: [{ classId: "c1", className: "JSS 1" }] } : undefined, isLoading: false }; } }));
vi.mock("@/features/report-cards/services/report-card.api", () => ({ reportCardApi: { getReleased: h.getReleased, listForClass: h.listForClass, generate: h.generate, publish: h.publish, saveRemarks: h.saveRemarks } }));
vi.mock("@/features/report-cards/components/report-export-dialog", () => ({ ReportExportDialog: () => null }));
vi.mock("@/features/report-cards/components/report-card-preview-dialog", () => ({ ReportCardPreviewDialog: () => null }));
vi.mock("sonner", () => ({ toast: { success: h.toastOk, error: h.toastErr } }));
import SchoolPage from "@/app/(dashboard)/school/report-cards/page";
import TeachingPage from "@/app/(dashboard)/teaching/report-cards/page";

const card = (id: string, status: "draft" | "published", name: string) => ({ id, status, student: { id: "s" + id, name, admissionNumber: null }, class: { id: "c1", name: "JSS 1" }, term: { id: "t1", name: "first", session: "26" }, totalScore: 1, averageScore: 70, position: 1, outOf: 2, subjects: 3, missingSubjects: 0, publishedAt: null });
const wrap = (ui: React.ReactElement) => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{ui}</QueryClientProvider>);
afterEach(() => { cleanup(); vi.clearAllMocks(); h.classesCalls.length = 0; h.myCalls.length = 0; h.can = new Set(["report_cards.generate", "report_cards.publish", "report_cards.principal_remark"]); });

describe.each([["school", SchoolPage], ["teaching", TeachingPage]] as const)("%s Report cards page", (_n, Page) => {
	it("builds drafts with the generate contract, publishes selected ids, and saves remarks, calling nothing else", async () => {
		h.listForClass.mockResolvedValue({ success: true, data: [card("k1", "draft", "Ada Obi"), card("k2", "published", "Bayo Lee")], meta: {} });
		h.generate.mockResolvedValue({ success: true, data: { created: 2, updated: 0, skipped: [] } });
		h.publish.mockResolvedValue({ success: true, data: { published: 0, guardiansTold: 0, notifyError: null, results: [{ id: "k1", ok: false, reason: "blocked" }] } });
		h.saveRemarks.mockResolvedValue({ success: true, data: {} });
		h.getReleased.mockResolvedValue({ success: true, data: { teacherRemark: "Good", principalRemark: "Keep going" } });
		const user = userEvent.setup(); wrap(<Page />);
		await user.selectOptions(screen.getByLabelText("Class"), "c1");
		await screen.findByText("Ada Obi");
		expect(h.listForClass).toHaveBeenCalledWith(expect.objectContaining({ classId: "c1", termId: "t1" }));
		await user.click(screen.getByRole("button", { name: /Build drafts/ }));
		await waitFor(() => expect(h.generate).toHaveBeenCalledWith({ classId: "c1", termId: "t1" }));
		expect(screen.queryByLabelText("Select Bayo Lee")).toBeNull();
		await user.click(screen.getByLabelText("Select Ada Obi"));
		await user.click(screen.getByRole("button", { name: /Publish selected \(1\)/ }));
		await waitFor(() => expect(h.publish).toHaveBeenCalledWith({ ids: ["k1"] }));
		await waitFor(() => expect(h.toastErr).toHaveBeenCalledWith(expect.stringMatching(/approved in the Report desk/)));
		await user.click(screen.getAllByRole("button", { name: /Remarks/ })[0]);
		await waitFor(() => expect(screen.getByLabelText(/Class teacher/)).toHaveValue("Good"));
		expect(screen.getByLabelText(/Principal/)).toHaveValue("Keep going");
		expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
		await user.type(screen.getByLabelText(/Class teacher/), " and kind");
		await user.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(h.saveRemarks).toHaveBeenCalledWith("k1", { teacherRemark: "Good and kind" }));
		expect(screen.getByRole("link", { name: /Report desk/ })).toHaveAttribute("href", expect.stringMatching(/report-desk$/));
	});
	it("shows no generate or publish action without the permission, and never offers Send", async () => {
		h.can = new Set();
		h.listForClass.mockResolvedValue({ success: true, data: [card("k1", "draft", "Ada Obi")], meta: {} });
		const user = userEvent.setup(); wrap(<Page />);
		await user.selectOptions(screen.getByLabelText("Class"), "c1");
		await screen.findByText("Ada Obi");
		expect(screen.queryByRole("button", { name: /Build drafts/ })).toBeNull();
		expect(screen.queryByRole("button", { name: /Publish selected/ })).toBeNull();
		expect(screen.queryByRole("button", { name: /Remarks/ })).toBeNull();
		expect(screen.queryByRole("button", { name: /Send/ })).toBeNull();
	});
});

describe("remarks dialog", () => {
	it("discards unsaved edits when closed and opened for another report card", async () => {
		h.listForClass.mockResolvedValue({ success: true, data: [card("k1", "draft", "Ada Obi"), card("k2", "draft", "Bayo Lee")], meta: {} });
		h.getReleased.mockImplementation(async (id: string) => ({ success: true, data: id === "k1" ? { teacherRemark: "Card A saved", principalRemark: "" } : { teacherRemark: "Card B saved", principalRemark: "" } }));
		const user = userEvent.setup(); wrap(<SchoolPage />);
		await user.selectOptions(screen.getByLabelText("Class"), "c1");
		await screen.findByText("Ada Obi");
		await user.click(screen.getAllByRole("button", { name: /Remarks/ })[0]);
		await waitFor(() => expect(screen.getByLabelText(/Class teacher/)).toHaveValue("Card A saved"));
		await user.clear(screen.getByLabelText(/Class teacher/));
		await user.type(screen.getByLabelText(/Class teacher/), "Unsaved edit from A");
		await user.click(screen.getByRole("button", { name: "Cancel" }));
		await user.click(screen.getAllByRole("button", { name: /Remarks/ })[1]);
		await waitFor(() => expect(screen.getByLabelText(/Class teacher/)).toHaveValue("Card B saved"));
		expect(screen.getByLabelText(/Class teacher/)).not.toHaveValue("Unsaved edit from A");
		expect(h.saveRemarks).not.toHaveBeenCalled();
	});
	it("sends only the field that changed, and can clear one on purpose", async () => {
		h.listForClass.mockResolvedValue({ success: true, data: [card("k1", "draft", "Ada Obi")], meta: {} });
		h.getReleased.mockResolvedValue({ success: true, data: { teacherRemark: "Good", principalRemark: "Keep going" } });
		h.saveRemarks.mockResolvedValue({ success: true, data: {} });
		const user = userEvent.setup(); wrap(<SchoolPage />);
		await user.selectOptions(screen.getByLabelText("Class"), "c1");
		await screen.findByText("Ada Obi");
		await user.click(screen.getByRole("button", { name: /Remarks/ }));
		await waitFor(() => expect(screen.getByLabelText(/Principal/)).toHaveValue("Keep going"));
		await user.clear(screen.getByLabelText(/Principal/));
		await user.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(h.saveRemarks).toHaveBeenCalledWith("k1", { principalRemark: null }));
		expect(h.saveRemarks.mock.calls[0][1]).not.toHaveProperty("teacherRemark");
	});
	it("never submits a field the person cannot edit", async () => {
		h.can = new Set(["report_cards.generate"]);
		h.listForClass.mockResolvedValue({ success: true, data: [card("k1", "draft", "Ada Obi")], meta: {} });
		h.getReleased.mockResolvedValue({ success: true, data: { teacherRemark: "Good", principalRemark: "Keep going" } });
		h.saveRemarks.mockResolvedValue({ success: true, data: {} });
		const user = userEvent.setup(); wrap(<SchoolPage />);
		await user.selectOptions(screen.getByLabelText("Class"), "c1");
		await screen.findByText("Ada Obi");
		await user.click(screen.getByRole("button", { name: /Remarks/ }));
		await waitFor(() => expect(screen.getByLabelText(/Class teacher/)).toHaveValue("Good"));
		expect(screen.queryByLabelText(/Principal/)).toBeNull();
		await user.type(screen.getByLabelText(/Class teacher/), "!");
		await user.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(h.saveRemarks).toHaveBeenCalledWith("k1", { teacherRemark: "Good!" }));
	});
});

describe("class lists load only for the page's own mode", () => {
	it("school mode enables useClasses and disables useMyClasses", () => {
		h.listForClass.mockResolvedValue({ success: true, data: [], meta: {} });
		wrap(<SchoolPage />);
		expect(h.classesCalls.every((e) => e === true) && h.classesCalls.length > 0).toBe(true);
		expect(h.myCalls.every((e) => e === false) && h.myCalls.length > 0).toBe(true);
	});
	it("teaching mode enables useMyClasses and disables useClasses", () => {
		h.listForClass.mockResolvedValue({ success: true, data: [], meta: {} });
		wrap(<TeachingPage />);
		expect(h.myCalls.every((e) => e === true) && h.myCalls.length > 0).toBe(true);
		expect(h.classesCalls.every((e) => e === false) && h.classesCalls.length > 0).toBe(true);
	});
});
