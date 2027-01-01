// @vitest-environment jsdom
import * as matchers from "@testing-library/jest-dom/matchers";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchReportPdf, PdfNotReadyError, type DocumentState } from "@/features/report-cards/services/report-pdf-flow";

expect.extend(matchers);

const blob = new Blob(["%PDF"]);
const ports = (states: DocumentState[]) => {
	const seq = [...states];
	return { request: vi.fn(async () => seq.shift()!), status: vi.fn(async () => seq.shift()!), download: vi.fn(async () => blob) };
};
const fast = { sleep: async () => undefined };

describe("PDF request, poll, download flow", () => {
	it("downloads at once when the document is already ready", async () => {
		const p = ports(["ready"]);
		expect(await fetchReportPdf(p, "r1", fast)).toBe(blob);
		expect(p.status).not.toHaveBeenCalled();
	});
	it("polls a pending document until it is ready, then downloads once", async () => {
		const p = ports(["pending", "pending", "ready"]);
		await fetchReportPdf(p, "r1", fast);
		expect(p.status).toHaveBeenCalledTimes(2); expect(p.download).toHaveBeenCalledTimes(1);
	});
	it("stops on failure and gives up after the check limit without downloading", async () => {
		const failed = ports(["pending", "failed"]);
		await expect(fetchReportPdf(failed, "r1", fast)).rejects.toMatchObject({ reason: "failed" });
		const slow = ports(["pending", "pending", "pending", "pending"]);
		await expect(fetchReportPdf(slow, "r1", { ...fast, maxChecks: 3 })).rejects.toBeInstanceOf(PdfNotReadyError);
		expect(slow.download).not.toHaveBeenCalled();
	});
});

const hooks = vi.hoisted(() => ({ can: true, list: [] as unknown[], save: vi.fn(), remove: vi.fn() }));
vi.mock("@/lib/use-access", () => ({ useAccess: () => ({ can: () => hooks.can, branchChoices: () => [{ id: "b1", name: "Lekki" }, { id: "b2", name: "Ikeja" }] }) }));
vi.mock("@/features/school/hooks/use-sessions", () => ({ useSessions: () => ({ data: [{ id: "s1", name: "2026/2027", terms: [{ id: "t1", name: "first", isCurrent: true }, { id: "t2", name: "second", isCurrent: false }] }] }) }));
vi.mock("@/features/classes/hooks/use-classes", () => ({ useClasses: () => ({ data: [{ id: "c1", name: "JSS 1", level: "JSS1" }] }) }));
vi.mock("@/features/report-cards/hooks/use-report-cards", () => ({
	useTemplateAssignments: () => ({ data: hooks.list, isLoading: false }),
	useSaveTemplateAssignment: () => ({ mutateAsync: hooks.save, isPending: false }),
	useRemoveTemplateAssignment: () => ({ mutate: hooks.remove }),
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
import { TemplateAssignmentsPanel } from "@/features/school/components/settings/template-assignments-panel";

afterEach(() => { cleanup(); vi.clearAllMocks(); hooks.can = true; hooks.list = []; });
const wrap = () => render(<QueryClientProvider client={new QueryClient()}><TemplateAssignmentsPanel /></QueryClientProvider>);

describe("template assignments panel", () => {
	it("renders nothing without the manage permission", () => {
		hooks.can = false; wrap();
		expect(screen.queryByLabelText("Template assignments")).toBeNull();
	});
	it("assigns a template to a class and lists and removes existing assignments", async () => {
		hooks.list = [{ id: "a1", scopeType: "class", scopeId: "c1", termId: "", templateKey: "modern" }];
		hooks.save.mockResolvedValue({}); wrap();
		expect(screen.getByText(/Class JSS 1: /)).toBeInTheDocument();
		const user = userEvent.setup();
		expect(screen.getByRole("button", { name: "Assign" })).toBeDisabled();
		await user.selectOptions(screen.getByLabelText("Class"), "c1");
		await user.selectOptions(screen.getByLabelText("Template"), "minimal");
		await user.click(screen.getByRole("button", { name: "Assign" }));
		await waitFor(() => expect(hooks.save).toHaveBeenCalledWith({ scopeType: "class", scopeId: "c1", templateKey: "minimal" }));
		await user.click(screen.getByRole("button", { name: "Remove assignment for JSS 1, every term" }));
		expect(hooks.remove.mock.calls[0][0]).toBe("a1");
	});
	it("targets a branch for one term", async () => {
		hooks.save.mockResolvedValue({}); wrap();
		const user = userEvent.setup();
		await user.selectOptions(screen.getByLabelText("Applies to"), "branch");
		await user.selectOptions(screen.getByLabelText("Branch"), "b2");
		await user.selectOptions(screen.getByLabelText("Term"), "t2");
		await user.click(screen.getByRole("button", { name: "Assign" }));
		await waitFor(() => expect(hooks.save).toHaveBeenCalledWith({ scopeType: "branch", scopeId: "b2", termId: "t2", templateKey: "modern" }));
	});
	it("shows each stored assignment's scope and term", () => {
		hooks.list = [
			{ id: "a1", scopeType: "branch", scopeId: "b1", termId: "t1", templateKey: "minimal" },
			{ id: "a2", scopeType: "level", scopeId: "JSS1", termId: "", templateKey: "modern" },
		];
		wrap();
		expect(screen.getByText("Branch Lekki: Minimal · first term, 2026/2027")).toBeInTheDocument();
		expect(screen.getByText(/^Level JSS1: .* · every term$/)).toBeInTheDocument();
	});
});
