/*
| R2.4 W2: a registered renderer version is immutable. This pins the exact output of each one. If this fails you changed what already-released reports print:
| restore the renderer and ship the change as a NEW version (see src/infrastructure/pdf/render-versions.ts). Never just update the hash.
*/
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { currentRenderVersion, rendererFor, useRenderVersionForTests } from "../../src/infrastructure/pdf/render-versions";
import { REPORT_CARD_TEMPLATES, ReportCardTemplateData } from "../../src/infrastructure/pdf/report-card.html";

const card: ReportCardTemplateData = {
	school: { name: "Pin School", logoUrl: "https://files.test/logo.png", motto: "Motto", address: "1 Road" },
	student: { firstName: "Ada", lastName: "Obi", admissionNumber: "A/1", photoUrl: null, gender: "female" },
	className: "JSS 1", sessionName: "2026/2027", termName: "First Term",
	subjects: [{ subjectName: "Maths", teacher: null, parts: [{ position: 1, name: "CA", maxScore: 40, score: 30, absent: false }, { position: 2, name: "Exam", maxScore: 60, score: null, absent: true }], total: 30, grade: "F", remark: "Fair", isPass: false, position: 2, outOf: 3 }],
	missingSubjects: ["English"], totalScore: 30, averageScore: 30, overallGrade: { grade: "F", remark: "Fair" }, position: 2, totalStudents: 3,
	attendance: { marked: 10, present: 8, absent: 1, late: 1, excused: 0 }, teacherRemark: "t", principalRemark: "p",
	branding: { primaryColor: "#123456", secondaryColor: "#eeeeee", stampUrl: "https://files.test/stamp.png", signatureUrl: "https://files.test/sign.png" },
	letterhead: { imageUrl: "https://files.test/head.png", contentTopMm: 40, contentBottomMm: 20 }, draft: true,
};
const output = (version: string): string => {
	const r = rendererFor(version);
	const parts = REPORT_CARD_TEMPLATES.map(t => r.many(t, [card, card]));
	parts.push(r.sections([{ name: "modern", list: [card] }, { name: "minimal", list: [card] }]));
	return createHash("sha256").update(parts.join("\n")).digest("hex");
};

const PINNED: Record<string, string> = { "1": "ff1442e879e8c43b18073aba95493c71425f6c82b8a2aaccbe5b56690bd6f6e2" };

describe("R2.4 W2 renderer versions", () => {
	for (const [version, hash] of Object.entries(PINNED)) it(`version ${version} still prints exactly what it printed`, () => assert.equal(output(version), hash));
	it("the current version is pinned", () => assert.ok(PINNED[currentRenderVersion()]));
	it("an upgrade leaves earlier versions in place", () => {
		const undo = useRenderVersionForTests("2", { many: () => "new", sections: () => "new" });
		try { assert.equal(currentRenderVersion(), "2"); assert.equal(output("1"), PINNED["1"]); } finally { undo(); }
		assert.equal(currentRenderVersion(), "1");
	});
});
