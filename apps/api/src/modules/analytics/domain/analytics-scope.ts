import type { Scope } from "../../../foundation/access.service";
import { analyticsErrors } from "./analytics.errors";

/*
| WHO MAY SEE WHICH SLICE (pure).
| The caller's scope comes from the permission they hold (Access.scopeOf / branchScope), never from the request.
| A client-supplied branch only NARROWS what the caller is already allowed to see; it can never widen it.
|
|   ALL       school-wide; a branch filter is allowed for any branch of the school
|   BRANCH    only the caller's branches; a filter outside them is refused
|   ASSIGNED  a teacher: the underlying module's assigned-class scope applies; a branch filter is refused
*/
export type ScopeLevel = "ALL" | "BRANCH" | "ASSIGNED";
export interface AnalyticsScope { level: ScopeLevel; branchIds: string[] }

export function toAnalyticsScope(scope: Scope | null, branchIds: ReadonlySet<string> | string[]): AnalyticsScope | null {
    if (scope === "ALL") return { level: "ALL", branchIds: [] };
    if (scope === "BRANCH") return { level: "BRANCH", branchIds: [...branchIds] };
    if (scope === "ASSIGNED") return { level: "ASSIGNED", branchIds: [] };
    return null;                                    // OWN or not held: no analytics scope (students and guardians have no analytics in v1)
}

/**
 * The branches a query must be limited to, or null for "no branch filter".
 * An empty array means "no branch at all": the query must return nothing (a branch person assigned to no branch sees nothing).
 */
export function resolveBranchFilter(scope: AnalyticsScope, requestedBranchId?: string | null): string[] | null {
    if (scope.level === "ALL")      return requestedBranchId ? [requestedBranchId] : null;
    if (scope.level === "BRANCH") {
        if (!requestedBranchId) return scope.branchIds;
        if (!scope.branchIds.includes(requestedBranchId)) throw analyticsErrors.branchForbidden();
        return [requestedBranchId];
    }
    if (requestedBranchId) throw analyticsErrors.branchForbidden();
    return null;
}
