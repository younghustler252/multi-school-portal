import type { Access } from "../../../foundation/access.service";
import { PermissionDeniedError } from "../../../shared/errors/domain.errors";
import { Where } from "../repositories/analytics-read.repository";

/* Small helpers shared by every school report: the module permission check and how branch filters compose with scope fragments. */

/** Holds the module permission with a usable scope (school-wide, branch, or assigned classes; "own" is not an analytics scope). */
export const holds = (access: Access, key: string): boolean => access.can(key) && access.scopeOf(key) !== "OWN";
export const needs = (access: Access, key: string): void => { if (!holds(access, key)) throw new PermissionDeniedError(key); };

export const branchWhere = (branchIds: string[] | null, field: "branchId" | "class" | "branches"): Where => {
    if (branchIds === null) return {};
    if (field === "branchId") return { branchId: { in: branchIds } };
    if (field === "class")    return { class: { branchId: { in: branchIds } } };
    return { branches: { some: { branchId: { in: branchIds } } } };
};

/** Both fragments must hold (an intersection). Empty fragments are dropped. */
export const both = (a: Where, b: Where): Where => ({ AND: [a, b].filter(x => Object.keys(x).length > 0) });
