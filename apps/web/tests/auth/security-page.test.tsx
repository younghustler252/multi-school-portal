// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/dom";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

// Mocked at the HTTP client, so the real services decide the paths and parameters.
vi.mock("@/lib/api/api-client", () => ({ API: { get: vi.fn(), post: vi.fn(), delete: vi.fn() }, apiCall: vi.fn() }));
vi.mock("@/stores/auth.store", () => ({ useAuthStore: (pick: (s: unknown) => unknown) => pick({ user: { id: "me" } }) }));

import SecurityPage from "@/app/(super-admin)/security/page";
import { API } from "@/lib/api/api-client";

const account = (id: string, first: string, over: object = {}) =>
	({ id, email: `${id}@example.test`, firstName: first, lastName: "Admin", isActive: true, platformMember: { status: "active" }, ...over });
const everyone = [
	account("me", "Me"), account("ada", "Ada"), account("bola", "Bola"),
	account("gone", "Gone", { isActive: false }), account("susp", "Susp", { platformMember: { status: "suspended" } }),
	account("teacher", "Teacher", { platformMember: null }),
];
const ok = <T,>(data: T) => ({ success: true as const, message: "ok", data });

let root: Root | null = null;
function render() {
	const host = document.body.appendChild(document.createElement("div"));
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	act(() => { root = createRoot(host); root.render(createElement(QueryClientProvider, { client }, createElement(SecurityPage))); });
}
const select = () => screen.getByLabelText("Administrator") as HTMLSelectElement;
const issueButton = () => screen.getByRole("button", { name: "Issue setup code" }) as HTMLButtonElement;
const type = (label: string | RegExp, value: string, index = 0) => fireEvent.change(screen.getAllByLabelText(label)[index], { target: { value } });

beforeEach(() => {
	vi.clearAllMocks();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.mocked(API.get).mockImplementation((async (_url: string, config?: { params?: { search?: string } }) =>
		ok(config?.params?.search ? everyone.filter((u) => u.id === config.params!.search) : everyone)) as never);
});
afterEach(() => { act(() => root?.unmount()); root = null; document.body.innerHTML = ""; });

describe("set up another administrator", () => {
	it("asks GET /users for active platform members, and offers only other active administrators", async () => {
		render();
		await screen.findByRole("option", { name: "Ada Admin (ada@example.test)" });
		expect(API.get).toHaveBeenCalledWith("/users", { params: { platformMember: "true", isActive: "true", sort: "email", limit: 100 } });
		expect([...select().options].map((o) => o.value)).toEqual(["", "ada", "bola"]);
		expect(issueButton().disabled).toBe(true);
	});

	it("issues the grant to the chosen person and names them", async () => {
		vi.mocked(API.post).mockResolvedValue(ok({ grant: "SETUP-CODE" }) as never);
		render();
		await screen.findByRole("option", { name: /bola@/ });
		fireEvent.change(select(), { target: { value: "bola" } });
		type("Your 6-digit code", "123456", 1);
		fireEvent.click(issueButton());
		await screen.findByText(/Setup code for bola@example\.test/);
		expect(API.post).toHaveBeenCalledWith("/auth/mfa/admins/bola/grant", { code: "123456" });
	});

	it("drops a selection that a search hides, so nothing can be issued to an unseen person", async () => {
		render();
		await screen.findByRole("option", { name: /bola@/ });
		fireEvent.change(select(), { target: { value: "bola" } });
		expect(issueButton().disabled).toBe(false);
		type("Find by name or email", "ada");
		await waitFor(() => expect(screen.queryByRole("option", { name: /bola@/ })).toBeNull());
		await screen.findByRole("option", { name: /ada@/ });
		expect(select().value).toBe("");
		expect(issueButton().disabled).toBe(true);
		expect(API.post).not.toHaveBeenCalled();
	});

	it("does not bring an earlier selection back when the search is cleared", async () => {
		render();
		await screen.findByRole("option", { name: /bola@/ });
		fireEvent.change(select(), { target: { value: "bola" } });
		type("Find by name or email", "ada");
		await waitFor(() => expect(screen.queryByRole("option", { name: /bola@/ })).toBeNull());
		type("Find by name or email", "");
		await screen.findByRole("option", { name: /bola@/ });
		expect(select().value).toBe("");
		expect(select().selectedOptions[0].textContent).toBe("Choose…");
		expect(issueButton().disabled).toBe(true);
		fireEvent.change(select(), { target: { value: "bola" } });
		expect(issueButton().disabled).toBe(false);
	});

	it("says so when the list is refused", async () => {
		vi.mocked(API.get).mockRejectedValue(new Error("403"));
		render();
		await screen.findByText(/Could not load the administrators/);
		expect(issueButton().disabled).toBe(true);
	});
});
