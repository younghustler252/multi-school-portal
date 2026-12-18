import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { REVISION_STATUSES, assertMove, canMove, isOpenStatus, requireReason } from "../../src/modules/report-cards/domain/revision-lifecycle";

const LEGAL: Record<string, string[]> = {
	draft: ["submitted", "discarded"],
	submitted: ["under_review", "returned", "draft"],
	under_review: ["returned", "approved"],
	returned: [],
	approved: ["released", "replaced", "returned"],
	released: ["superseded", "withdrawn"],
	superseded: [], withdrawn: [], replaced: [], discarded: [],
};

describe("revision lifecycle transitions", () => {
	it("allows exactly the documented moves and nothing else", () => {
		for (const from of REVISION_STATUSES) for (const to of REVISION_STATUSES) {
			assert.equal(canMove(from, to), LEGAL[from].includes(to), `${from} -> ${to}`);
		}
	});

	it("returned is frozen history: it has no way out and is not an open status", () => {
		for (const to of REVISION_STATUSES) assert.equal(canMove("returned", to), false, `returned -> ${to}`);
		assert.equal(isOpenStatus("returned"), false);
		assert.equal(isOpenStatus("approved"), true);
		assert.equal(isOpenStatus("released"), false);
	});

	it("an illegal move throws the lifecycle error code", () => {
		assert.throws(() => assertMove("withdrawn", "released"), (e: any) => e.code === "REPORT_CARD_ILLEGAL_TRANSITION");
		assert.throws(() => assertMove("draft", "released"), (e: any) => e.code === "REPORT_CARD_ILLEGAL_TRANSITION", "there is no direct draft release");
		assert.doesNotThrow(() => assertMove("approved", "released"));
	});

	it("a reason must be non-empty after trimming", () => {
		assert.throws(() => requireReason("   "), (e: any) => e.code === "REPORT_CARD_REASON_REQUIRED");
		assert.throws(() => requireReason(undefined as any), (e: any) => e.code === "REPORT_CARD_REASON_REQUIRED");
		assert.equal(requireReason("  because "), "because");
	});
});
