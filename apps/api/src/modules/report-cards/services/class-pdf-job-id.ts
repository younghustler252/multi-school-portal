import { createHash } from "node:crypto";

/*
| CLASS PDF QUEUE JOB IDENTITY (R2.4 S1). The id of a background class-PDF job is derived from the complete job scope, never from the content hash alone:
| school, tenant schema, term, class, the template actually used, the inclusion mode and the content hash. Two schools, classes, terms, templates or
| inclusion modes therefore never share a job even when the printed content hashes match, while the same exact request still shares one job.
|
| Format: "rcpdf-" + 64 lowercase hex (SHA-256). BullMQ 5 rejects custom ids that contain a colon (the Redis key separator) and ids that are only digits, so
| the id has neither. This is queue identity only: the hash is not secret and is never an authorization token (the status route checks tenant and class scope),
| and the PDF cache path and cache hash are separate and unchanged.
*/
export const CLASS_PDF_JOB_ID_PATTERN = /^rcpdf-[0-9a-f]{64}$/;
/** The id format before S1 (16 hex of the content hash). Accepted by the status route during the compatibility window and always answered as not found. */
/** Compatibility window: accepted by validation only so old clients receive the normal 404. Exit: delete this pattern from the API DTO and the shared contract in the first release after the one that ships R2.4 S1 (see REPORT_CARDS_R2_4_S1_IMPLEMENTATION_NOTE.md). */
export const LEGACY_CLASS_PDF_JOB_ID_PATTERN = /^[0-9a-f]{16}$/;
const SCOPE_VERSION = 1;

export interface ClassPdfJobScope {
	schoolId: string; tenantSchema: string; termId: string; classId: string;
	/** The template that will be printed after resolution (the school's default or the requested one), not the raw query value. */
	template: string;
	include: "published" | "all";
	contentHash: string;
}

/** A JSON array of strings in a fixed order: every field is quoted and escaped, so no two different scopes can produce the same text. */
export function canonicalClassPdfScope(scope: ClassPdfJobScope): string {
	return JSON.stringify(["class-pdf-job", SCOPE_VERSION, scope.schoolId, scope.tenantSchema, scope.termId, scope.classId, scope.template, scope.include, scope.contentHash]);
}

export function classPdfJobId(scope: ClassPdfJobScope): string {
	return `rcpdf-${createHash("sha256").update(canonicalClassPdfScope(scope), "utf8").digest("hex")}`;
}
