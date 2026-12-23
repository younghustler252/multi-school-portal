import test from "node:test";
import assert from "node:assert/strict";
import { CLASS_PDF_JOB_ID_PATTERN, LEGACY_CLASS_PDF_JOB_ID_PATTERN, canonicalClassPdfScope, classPdfJobId, type ClassPdfJobScope } from "../../src/modules/report-cards/services/class-pdf-job-id";
import { ClassPdfJobParams } from "../../src/modules/report-cards/dtos/report-card.dto";
import * as C from "../../../../packages/contracts/src";

const base: ClassPdfJobScope = {
	schoolId: "11111111-1111-4111-8111-111111111111", tenantSchema: "school_one", termId: "22222222-2222-4222-8222-222222222222", classId: "33333333-3333-4333-8333-333333333333",
	template: "classic", include: "published", contentHash: "0123456789abcdef",
};

test("the id is rcpdf- plus a full 64-hex digest: colon-free and never numeric", () => {
	const id = classPdfJobId(base);
	assert.match(id, CLASS_PDF_JOB_ID_PATTERN);
	assert.equal(id.length, 70);
	assert.ok(!id.includes(":"));
	assert.ok(!/^\d+$/.test(id));
});

test("the same complete scope always gives the same id", () => {
	assert.equal(classPdfJobId(base), classPdfJobId({ ...base }));
	assert.equal(classPdfJobId({ ...base }), classPdfJobId(JSON.parse(JSON.stringify(base))));
});

test("changing any one field of the scope changes the id", () => {
	const seen = new Set([classPdfJobId(base)]);
	const changes: Partial<ClassPdfJobScope>[] = [
		{ schoolId: "11111111-1111-4111-8111-111111111112" }, { tenantSchema: "school_two" }, { termId: "22222222-2222-4222-8222-222222222223" },
		{ classId: "33333333-3333-4333-8333-333333333334" }, { template: "modern" }, { include: "all" }, { contentHash: "0123456789abcdee" },
	];
	for (const c of changes) seen.add(classPdfJobId({ ...base, ...c }));
	assert.equal(seen.size, changes.length + 1, "every single-field change produced a different id");
});

test("identical content in two schools gets two ids", () => {
	assert.notEqual(classPdfJobId(base), classPdfJobId({ ...base, schoolId: "99999999-9999-4999-8999-999999999999", tenantSchema: "school_nine" }));
});

test("the encoding is unambiguous: moving characters between neighbouring fields cannot give the same id", () => {
	const a = { ...base, schoolId: "ab", tenantSchema: "c" }, b = { ...base, schoolId: "a", tenantSchema: "bc" };
	assert.notEqual(canonicalClassPdfScope(a), canonicalClassPdfScope(b));
	assert.notEqual(classPdfJobId(a), classPdfJobId(b));
	const quote = { ...base, termId: `x","y`, classId: "z" }, split = { ...base, termId: "x", classId: `y","z` };
	assert.notEqual(classPdfJobId(quote), classPdfJobId(split));
});

test("the DTO accepts the new id and the old 16-hex id (answered as not found later) and nothing else", () => {
	const ok = (jobId: string) => ClassPdfJobParams.safeParse({ jobId }).success;
	assert.ok(ok(classPdfJobId(base)));
	assert.ok(ok("0123456789abcdef"));
	assert.ok(LEGACY_CLASS_PDF_JOB_ID_PATTERN.test("0123456789abcdef"));
	for (const bad of ["", "abc", `rcpdf-${"a".repeat(63)}`, `rcpdf-${"a".repeat(65)}`, `rcpdf-${"A".repeat(64)}`, `school1:${"a".repeat(16)}`, "a".repeat(64), `rcpdf-${"a".repeat(64)}\n`]) assert.equal(ok(bad), false, bad);
});

test("the shared contract validates ids exactly as the API DTO does", () => {
	for (const jobId of [classPdfJobId(base), "0123456789abcdef", "abc", `rcpdf-${"g".repeat(64)}`, ""]) {
		assert.equal(C.ClassPdfJobParamsRequest.safeParse({ jobId }).success, ClassPdfJobParams.safeParse({ jobId }).success, jobId);
	}
});
