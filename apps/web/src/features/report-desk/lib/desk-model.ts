import { isApiError } from "@/lib/api/api-error";
import { DESK_ATTENTION, DESK_STATUSES, type DeskAttention, type DeskPaginationMeta, type DeskStage, type DeskStatus } from "@schoolos/contracts";

/*
| REPORT DESK: pure presentation logic (no React, no network). The server decides every number, total and permission; this only names things,
| keeps the filters in the URL, and turns an API failure into a message a person can act on.
*/
export const STAGE_LABELS: Record<DeskStage, string> = {
	expected: "Not started", draft: "Draft", submitted: "Submitted", under_review: "Under review", returned: "Returned", approved: "Approved", published: "Published",
};
export const STATUS_LABELS: Record<DeskStatus, string> = { ...STAGE_LABELS, ready_for_publication: "Ready for publication" };
export const ATTENTION_LABELS: Record<DeskAttention, string> = {
	returned_awaiting_correction: "Returned, awaiting correction",
	submitted_awaiting_claim: "Submitted, awaiting a reviewer",
	under_review: "Under review",
	stale_source: "Source data changed",
	incomplete_required_content: "Required subjects missing",
	approved_awaiting_release: "Approved, awaiting release",
};
export const STAGE_ORDER: DeskStage[] = ["expected", "draft", "submitted", "under_review", "returned", "approved", "published"];

export interface DeskFilters {
	termId?: string; branchId?: string; classId?: string; teacherId?: string; reviewerId?: string;
	status?: DeskStatus; attention?: DeskAttention; page: number;
}
export const DEFAULT_LIMIT = 25;
const ID_KEYS = ["termId", "branchId", "classId", "teacherId", "reviewerId"] as const;

/** Filters from the address bar. Unknown values are dropped (never sent to the API), the page is at least 1. */
export function filtersFromSearch(search: URLSearchParams): DeskFilters {
	const f: DeskFilters = { page: 1 };
	for (const k of ID_KEYS) { const v = search.get(k); if (v) f[k] = v; }
	const status = search.get("status"); if (status && (DESK_STATUSES as readonly string[]).includes(status)) f.status = status as DeskStatus;
	const attention = search.get("attention"); if (attention && (DESK_ATTENTION as readonly string[]).includes(attention)) f.attention = attention as DeskAttention;
	const page = Number(search.get("page")); if (Number.isInteger(page) && page > 1) f.page = page;
	return f;
}

/** The address-bar form of the filters: defaults (page 1, empty values) are left out, so the same view always has the same URL. */
export function filtersToSearch(f: DeskFilters): URLSearchParams {
	const out = new URLSearchParams();
	for (const k of ID_KEYS) if (f[k]) out.set(k, f[k]!);
	if (f.status) out.set("status", f.status);
	if (f.attention) out.set("attention", f.attention);
	if (f.page > 1) out.set("page", String(f.page));
	return out;
}

/** Changing any filter goes back to page 1; changing only the page keeps the filters. */
export function withFilter(f: DeskFilters, change: Partial<DeskFilters>): DeskFilters {
	const touchesFilter = (Object.keys(change) as (keyof DeskFilters)[]).some(k => k !== "page");
	return { ...f, ...change, page: touchesFilter && change.page === undefined ? 1 : change.page ?? f.page };
}

/** What to say about the page the server returned. The total always comes from the server, even when the page is out of range. */
export function pageState(meta: DeskPaginationMeta | undefined, rows: number): "loading" | "empty" | "out_of_range" | "rows" {
	if (!meta) return "loading";
	if (rows > 0) return "rows";
	return meta.total > 0 ? "out_of_range" : "empty";
}
export const lastPageOf = (meta: DeskPaginationMeta): number => Math.max(1, meta.totalPages);

export type FailureKind = "forbidden" | "not_found" | "conflict" | "invalid" | "unreachable" | "unknown";
export interface Failure { kind: FailureKind; message: string; code: string | null }

/** An API failure as the screens show it. The message is the API's own plain-language text; the kind only picks the layout. */
export function failureOf(error: unknown): Failure {
	if (!isApiError(error)) return { kind: "unknown", message: error instanceof Error && error.message ? error.message : "Something went wrong. Please try again.", code: null };
	const kind: FailureKind = error.status === 403 ? "forbidden" : error.status === 404 ? "not_found" : error.status === 409 || error.status === 422 ? "conflict"
		: error.status === 400 ? "invalid" : error.status == null ? "unreachable" : "unknown";
	return { kind, message: error.message, code: String(error.code) };
}

/** "3 days ago": informational only. There is no threshold, colour or warning attached to age (decision G4). */
export function elapsedLabel(iso: string | null | undefined, now: Date): string | null {
	if (!iso) return null;
	const then = new Date(iso).getTime();
	if (Number.isNaN(then)) return null;
	const minutes = Math.max(0, Math.floor((now.getTime() - then) / 60000));
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
	const days = Math.floor(hours / 24);
	return `${days} day${days === 1 ? "" : "s"} ago`;
}

export interface TermOption { id: string; label: string }
interface SessionWithTerms { name: string; terms?: { id: string; name: string }[] }

/** Reporting periods for the selector, newest school year first (the order GET /sessions returns), terms in calendar order within a year. */
export function termOptions(sessions: SessionWithTerms[] | undefined): TermOption[] {
	return (sessions ?? []).flatMap(s => (s.terms ?? []).map(t => ({ id: t.id, label: `${s.name}, ${t.name}` })));
}
