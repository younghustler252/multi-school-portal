// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/dom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";

/*
| The accept page with the REAL component, store and error mapping. Only the API modules, the router and the branding
| widgets are replaced.
*/
const nav = vi.hoisted(() => ({ replace: vi.fn(), query: "" }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: nav.replace }), useSearchParams: () => new URLSearchParams(nav.query) }));
// Next's Link loads Next's own React wiring; a plain anchor is all these tests need.
vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }));
vi.mock("@/components/layout/logo", () => ({ Logo: () => null }));
vi.mock("@/components/layout/platform-name", () => ({ PlatformName: () => null }));
vi.mock("@/features/auth/services/auth.api", () => ({ authApi: { validateInvite: vi.fn(), acceptInvite: vi.fn(), login: vi.fn(), logout: vi.fn() } }));
vi.mock("@/features/user/services/user.api", () => ({ userApi: { getMe: vi.fn(), getMyPermissions: vi.fn() } }));

import { AcceptInvite } from "@/features/auth/components/accept-invite";
import { authApi } from "@/features/auth/services/auth.api";
import { userApi } from "@/features/user/services/user.api";
import { initialSessionState } from "@/lib/auth/session-reducer";
import { useAuthStore } from "@/stores/auth.store";

// The app's own React renders (a workspace can hold a second copy higher up, which a wrapper library would pick).
let root: Root | null = null;
function render(ui: ReactElement) {
	const host = document.body.appendChild(document.createElement("div"));
	act(() => { root = createRoot(host); root.render(ui); });
}
function cleanup() {
	act(() => root?.unmount());
	root = null;
	document.body.innerHTML = "";
}

// Generated per run: nothing secret-looking in the source.
const random = () => Math.random().toString(36).slice(2);
const TOKEN = `${random()}${random()}`;
const meetsFormRules = () => ["Aa", 1, "!", random()].join("");
const PASSWORD = meetsFormRules();
const preview = (over: object = {}) => ({ success: true as const, message: "ok", data: {
	email: "ada@school.test", persona: "STAFF" as const, roleName: "Teacher", schoolName: "Hill School",
	accountExists: false, expiresAt: "2099-01-01T00:00:00.000Z", ...over,
} });
const fail = (code: string, message = `server says ${code}`) => ({ success: false as const, code, message });
const accepted = (mustChangePassword = false) => ({ success: true as const, message: "ok", data: {
	status: "AUTHENTICATED" as const, user: { id: "u1", email: "ada@school.test", isEmailVerified: true, mustChangePassword },
	session: { kind: "school" as const, schoolId: "s1", membershipId: "m1", persona: "STAFF" as const }, tokens: { accessToken: "a", refreshToken: "r" },
} });

const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const title = (name: string | RegExp) => screen.findByRole("heading", { name });
function fillNew() {
	type("First name", "Ada"); type("Last name", "Obi"); type("Choose a password", PASSWORD); type("Confirm password", PASSWORD);
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	nav.query = `token=${TOKEN}`;
	useAuthStore.setState({ ...initialSessionState, user: null });
	vi.mocked(userApi.getMe).mockResolvedValue({ id: "u1", session: { kind: "school" } } as never);
	vi.mocked(userApi.getMyPermissions).mockResolvedValue({ permissions: [] } as never);
});
afterEach(cleanup);

describe("preview states", () => {
	it("without a token asks for the email link and calls nothing", async () => {
		nav.query = "";
		render(<AcceptInvite />);
		await title("This link is incomplete");
		expect(authApi.validateInvite).not.toHaveBeenCalled();
	});

	it("takes the token out of the address bar and never writes it to storage", async () => {
		window.history.replaceState(null, "", `/accept-invite?token=${TOKEN}`);
		vi.mocked(authApi.validateInvite).mockResolvedValue(preview());
		render(<AcceptInvite />);
		await title("Join Hill School");
		expect(window.location.search).toBe("");
		expect(authApi.validateInvite).toHaveBeenCalledWith(TOKEN);
		expect(localStorage.length + sessionStorage.length).toBe(0);
	});

	it.each([
		["INVITE_EXPIRED", "This invitation has expired"],
		["INVITE_REVOKED", "This invitation is no longer valid"],
		["NOT_FOUND", "We couldn't find this invitation"],
		["INVITE_ALREADY_USED", "This invitation has already been accepted"],
	])("%s shows why and offers no form", async (code, heading) => {
		vi.mocked(authApi.validateInvite).mockResolvedValue(fail(code));
		render(<AcceptInvite />);
		await title(heading);
		expect(screen.queryByRole("button")).toBeNull();
		expect(screen.queryByLabelText(/password/i)).toBeNull();
	});

	it("a failed check can be retried", async () => {
		vi.mocked(authApi.validateInvite).mockResolvedValueOnce(fail("NETWORK_ERROR")).mockResolvedValue(preview());
		render(<AcceptInvite />);
		await title("We couldn't check your invitation");
		click("Try again");
		await title("Join Hill School");
	});

	it("a usable preview with a past expiry is offered for password proof only", async () => {
		vi.mocked(authApi.validateInvite).mockResolvedValue(preview({ accountExists: true, expiresAt: "2000-01-01T00:00:00.000Z" }));
		render(<AcceptInvite />);
		await title("Join Hill School");
		expect(screen.getByText(/You already started accepting/)).toBeTruthy();
		expect(screen.getByLabelText("Current password")).toBeTruthy();
		expect(screen.queryByLabelText("First name")).toBeNull();
	});
});

describe("submission", () => {
	it("validates the new-account form before calling the API", async () => {
		vi.mocked(authApi.validateInvite).mockResolvedValue(preview());
		render(<AcceptInvite />);
		await title("Join Hill School");
		type("First name", "Ada"); type("Choose a password", "weak"); type("Confirm password", "other");
		click("Create account and accept");
		await screen.findByText("Last name is required");
		expect(screen.getByText("Passwords do not match")).toBeTruthy();
		expect(authApi.acceptInvite).not.toHaveBeenCalled();
	});

	it("new account: sends the backend's fields, enters the session once and goes home", async () => {
		vi.mocked(authApi.validateInvite).mockResolvedValue(preview());
		vi.mocked(authApi.acceptInvite).mockResolvedValue(accepted());
		render(<AcceptInvite />);
		await title("Join Hill School");
		fillNew();
		click("Create account and accept");
		await waitFor(() => expect(nav.replace).toHaveBeenCalledWith("/home"));
		expect(authApi.acceptInvite).toHaveBeenCalledTimes(1);
		expect(authApi.acceptInvite).toHaveBeenCalledWith({ token: TOKEN, firstName: "Ada", lastName: "Obi", password: PASSWORD, confirmPassword: PASSWORD, phone: undefined });
		expect(useAuthStore.getState().status).toBe("ready");
		expect(localStorage.length + sessionStorage.length).toBe(0);
	});

	it("existing account: sends only the password; a wrong one changes nothing", async () => {
		vi.mocked(authApi.validateInvite).mockResolvedValue(preview({ accountExists: true }));
		vi.mocked(authApi.acceptInvite).mockResolvedValue(fail("INVALID_CREDENTIALS"));
		render(<AcceptInvite />);
		await title("Join Hill School");
		click("Accept invitation");
		await screen.findByText("Enter your password");
		expect(authApi.acceptInvite).not.toHaveBeenCalled();
		type("Current password", `${PASSWORD}-wrong`);
		click("Accept invitation");
		await screen.findByText("That password doesn't match the account for this email.");
		expect(authApi.acceptInvite).toHaveBeenCalledWith({ token: TOKEN, password: `${PASSWORD}-wrong` });
		expect(useAuthStore.getState().status).toBe(initialSessionState.status);
		expect(nav.replace).not.toHaveBeenCalled();
		expect(authApi.validateInvite).toHaveBeenCalledTimes(1);
	});

	it("must-change-password goes to the change page", async () => {
		vi.mocked(authApi.validateInvite).mockResolvedValue(preview({ accountExists: true }));
		vi.mocked(authApi.acceptInvite).mockResolvedValue(accepted(true));
		render(<AcceptInvite />);
		await title("Join Hill School");
		type("Current password", PASSWORD);
		click("Accept invitation");
		await waitFor(() => expect(nav.replace).toHaveBeenCalledWith("/change-password"));
	});

	it("accepted but the session cannot be read back: says sign in, never pretends to be signed in", async () => {
		vi.mocked(authApi.validateInvite).mockResolvedValue(preview({ accountExists: true }));
		vi.mocked(authApi.acceptInvite).mockResolvedValue(accepted());
		vi.mocked(userApi.getMe).mockRejectedValue(new Error("no cookie"));
		render(<AcceptInvite />);
		await title("Join Hill School");
		type("Current password", PASSWORD);
		click("Accept invitation");
		await title("Your account is ready");
		expect(screen.getByRole("link", { name: "Go to sign in" })).toBeTruthy();
		expect(nav.replace).not.toHaveBeenCalled();
	});

	it.each([
		["SESSION_AUTHORITY_LOST", "Your account is ready"],
		["SESSION_ALREADY_ISSUED", "Your account is ready"],
		["PERSONA_INACTIVE", "This invitation can't be completed"],
		["INVITE_REVOKED", "This invitation is no longer valid"],
	])("accept answering %s ends the form", async (code, heading) => {
		vi.mocked(authApi.validateInvite).mockResolvedValue(preview());
		vi.mocked(authApi.acceptInvite).mockResolvedValue(fail(code));
		render(<AcceptInvite />);
		await title("Join Hill School");
		fillNew();
		click("Create account and accept");
		await title(heading);
		expect(screen.queryByRole("button")).toBeNull();
		expect(nav.replace).not.toHaveBeenCalled();
	});

	it("unconfirmed result: re-checks, and switches to password proof if the account now exists", async () => {
		vi.mocked(authApi.validateInvite).mockResolvedValueOnce(preview()).mockResolvedValue(preview({ accountExists: true }));
		vi.mocked(authApi.acceptInvite).mockResolvedValueOnce(fail("NETWORK_ERROR")).mockResolvedValue(accepted());
		render(<AcceptInvite />);
		await title("Join Hill School");
		fillNew();
		click("Create account and accept");
		await screen.findByLabelText("Current password");
		expect(screen.getByRole("alert").textContent).toContain("couldn't confirm");
		expect(nav.replace).not.toHaveBeenCalled();
		type("Current password", PASSWORD);
		click("Accept invitation");
		await waitFor(() => expect(nav.replace).toHaveBeenCalledWith("/home"));
	});

	it("unconfirmed result that did complete: the re-check sends the person to sign in", async () => {
		vi.mocked(authApi.validateInvite).mockResolvedValueOnce(preview()).mockResolvedValue(fail("INVITE_ALREADY_USED"));
		vi.mocked(authApi.acceptInvite).mockResolvedValue(fail("UNKNOWN"));
		render(<AcceptInvite />);
		await title("Join Hill School");
		fillNew();
		click("Create account and accept");
		await title("This invitation has already been accepted");
	});

	it("in progress: shows the API message and keeps the form", async () => {
		vi.mocked(authApi.validateInvite).mockResolvedValue(preview({ accountExists: true }));
		vi.mocked(authApi.acceptInvite).mockResolvedValue(fail("ACCEPT_IN_PROGRESS", "Please wait a moment"));
		render(<AcceptInvite />);
		await title("Join Hill School");
		type("Current password", PASSWORD);
		click("Accept invitation");
		await screen.findByText("Please wait a moment");
		expect(await screen.findByLabelText("Current password")).toBeTruthy();
	});
});
