/*
| What the accept page does with each API answer. Pure, so it is tested without React.
|   closed    the invitation cannot be used from this page: show why, no form
|   sign-in   the account is ready or the invitation is already accepted: send the person to sign in
|   fix       the person can correct their input; nothing changed
|   retry     not confirmed: keep the form, and ask the API again what state the invitation is in
*/
export type InviteProblem =
	| { kind: "closed"; title: string; message: string }
	| { kind: "sign-in"; title: string; message: string }
	| { kind: "fix"; message: string }
	| { kind: "retry"; message: string };

const closed = (title: string, message: string): InviteProblem => ({ kind: "closed", title, message });
const ASK = "Ask your school administrator to send a new one.";

export function describeInviteProblem(code: string, serverMessage: string): InviteProblem {
	switch (code) {
		case "INVITE_EXPIRED": return closed("This invitation has expired", ASK);
		case "INVITE_REVOKED": return closed("This invitation is no longer valid", ASK);
		case "NOT_FOUND": return closed("We couldn't find this invitation", "Check that you opened the full link from your email. " + ASK);
		case "INVITE_ALREADY_USED":
			return { kind: "sign-in", title: "This invitation has already been accepted", message: "Sign in with your email and password." };
		case "SESSION_AUTHORITY_LOST":
		case "SESSION_ALREADY_ISSUED":
			return { kind: "sign-in", title: "Your account is ready", message: serverMessage };
		case "PERSONA_INACTIVE":
		case "PERSONA_LINKED_ELSEWHERE":
		case "ACCEPT_STATE_INCONSISTENT":
		case "ACCEPT_MEMBERSHIP_CONFLICT":
		case "ALREADY_MEMBER":
		case "ACCOUNT_INACTIVE":
			return closed("This invitation can't be completed", serverMessage);
		case "INVALID_CREDENTIALS": return { kind: "fix", message: "That password doesn't match the account for this email." };
		case "CONFLICT": // e.g. already has access: show what the API said and claim nothing more
		case "ACCOUNT_LOCKED":
		case "VALIDATION_ERROR":
		case "BAD_REQUEST":
		case "RATE_LIMITED":
			return { kind: "fix", message: serverMessage };
		case "ACCEPT_IN_PROGRESS":
		case "ACCEPT_CONFLICT":
		case "ACCEPT_ACCOUNT_CHANGED":
		case "ACCOUNT_EXISTS_SIGN_IN_REQUIRED":
			return { kind: "retry", message: serverMessage };
		default:
			return { kind: "retry", message: "We couldn't confirm that your invitation was accepted. Please try again." };
	}
}
