// @vitest-environment jsdom
import * as matchers from "@testing-library/jest-dom/matchers";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReportExportView } from "@schoolos/contracts";

expect.extend(matchers);

const h = vi.hoisted(() => ({ scope: "ALL" as "ALL" | "BRANCH" | null, terms: true, create: vi.fn(), status: vi.fn(), download: vi.fn(), retry: vi.fn(), toast: vi.fn() }));
vi.mock("@/lib/use-access", () => ({ useAccess: () => ({ can: () => h.scope !== null, scopeOf: () => h.scope, branchChoices: () => [{ id: "b1", name: "Lekki" }] }) }));
vi.mock("@/features/classes/hooks/use-classes", () => ({ useClasses: () => ({ data: [{ id: "c1", name: "JSS 1", branchId: "b1" }, { id: "c2", name: "JSS 2", branchId: "b2" }], isLoading: false }) }));
vi.mock("@/features/school/hooks/use-sessions", () => ({ useSessions: () => ({ data: h.terms ? [{ id: "s", name: "2026/2027", terms: [{ id: "t1", name: "first", isCurrent: true }] }] : undefined }) }));
vi.mock("@/stores/auth.store", () => ({ useAuthStore: (select: (s: unknown) => unknown) => select({ user: { id: "u1" } }) }));
vi.mock("@/features/report-cards/services/report-export.api", () => ({ reportExportApi: { create: h.create, status: h.status, download: h.download, retry: h.retry } }));
vi.mock("sonner", () => ({ toast: { error: h.toast, success: vi.fn() } }));
import { ReportExportPanel } from "@/features/report-cards/components/report-export-panel";

const klass = (classId: string, state: ReportExportView["classes"][number]["state"], reason: ReportExportView["classes"][number]["reason"] = null) =>
	({ classId, className: classId.toUpperCase(), state, cardCount: state === "ready" ? 2 : 0, reason });
const view = (state: ReportExportView["state"], classes: ReportExportView["classes"]): ReportExportView =>
	({ id: "e1", state, termId: "t1", scopeAll: false, requestedAt: "", expiresAt: null, complete: state === "ready", classes });
const ok = <T,>(data: T) => ({ success: true, message: "", data });
const navigate = vi.fn();
const wrap = () => render(<QueryClientProvider client={new QueryClient()}><ReportExportPanel navigate={navigate} /></QueryClientProvider>);

beforeEach(() => { window.localStorage.clear(); h.scope = "ALL"; h.terms = true; });
afterEach(() => { cleanup(); vi.resetAllMocks(); });

describe("report card export panel", () => {
	it("renders nothing without the export permission", () => {
		h.scope = null; wrap();
		expect(screen.queryByLabelText("New export")).toBeNull();
	});
	it("creates an export for chosen classes and shows per-class progress", async () => {
		const running = view("running", [klass("c1", "ready"), klass("c2", "queued")]);
		h.create.mockResolvedValue(ok(running)); h.status.mockResolvedValue(ok(running)); wrap();
		const user = userEvent.setup();
		expect(screen.getByRole("button", { name: "Create export" })).toBeDisabled();
		await user.click(screen.getByLabelText("JSS 1"));
		await user.click(screen.getByRole("button", { name: "Create export" }));
		expect(await screen.findByRole("status")).toHaveTextContent("Preparing (1 of 2 classes)");
		expect(h.create).toHaveBeenCalledWith({ termId: "t1", classIds: ["c1"] });
		expect(screen.queryByRole("button", { name: /Download/ })).toBeNull();
		expect(window.localStorage.getItem("report-export:u1")).toBe("e1");
	});
	it("creates a school-wide export", async () => {
		h.create.mockResolvedValue(ok(view("queued", []))); h.status.mockResolvedValue(ok(view("queued", []))); wrap();
		const user = userEvent.setup();
		await user.click(screen.getByLabelText("Whole school"));
		await user.click(screen.getByRole("button", { name: "Create export" }));
		await waitFor(() => expect(h.create).toHaveBeenCalledWith({ termId: "t1", all: true }));
	});
	it("still exports the current term for someone who cannot list terms", async () => {
		h.terms = false;
		h.create.mockResolvedValue(ok(view("queued", []))); h.status.mockResolvedValue(ok(view("queued", []))); wrap();
		const user = userEvent.setup();
		await user.click(screen.getByLabelText("JSS 1"));
		await user.click(screen.getByRole("button", { name: "Create export" }));
		await waitFor(() => expect(h.create).toHaveBeenCalledWith({ classIds: ["c1"] }));
	});
	it("offers a branch-scoped person only their branch's classes and no school-wide choice", () => {
		h.scope = "BRANCH"; wrap();
		expect(screen.getByLabelText("JSS 1")).toBeInTheDocument();
		expect(screen.queryByLabelText("JSS 2")).toBeNull();
		expect(screen.queryByLabelText("Whole school")).toBeNull();
	});
	it("resumes a partial export: labels the failure, retries, and downloads the signed URL", async () => {
		window.localStorage.setItem("report-export:u1", "e1");
		h.status.mockResolvedValue(ok(view("partial", [klass("c1", "ready"), klass("c2", "failed", "class_too_large")])));
		h.download.mockResolvedValue(ok({ url: "https://signed.test/z", expiresInSeconds: 900, filename: "report-cards.zip", partial: true }));
		h.retry.mockResolvedValue(ok(view("queued", [klass("c1", "ready"), klass("c2", "queued")])));
		wrap();
		const user = userEvent.setup();
		expect(await screen.findByText("Failed: too many report cards for one PDF")).toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Download partial ZIP" }));
		await waitFor(() => expect(navigate).toHaveBeenCalledWith("https://signed.test/z"));
		await user.click(screen.getByRole("button", { name: "Retry failed classes" }));
		await waitFor(() => expect(h.retry).toHaveBeenCalledWith("e1"));
		expect(await screen.findByText(/Waiting to start/)).toBeInTheDocument();
	});
	it("explains, by error code, that bulk export is switched off", async () => {
		h.create.mockResolvedValue({ success: false, message: "server text", code: "REPORT_EXPORT_DISABLED" }); wrap();
		const user = userEvent.setup();
		await user.click(screen.getByRole("button", { name: "Select all" }));
		await user.click(screen.getByRole("button", { name: "Create export" }));
		await waitFor(() => expect(h.toast).toHaveBeenCalledWith("Bulk export is not switched on yet."));
	});
});
