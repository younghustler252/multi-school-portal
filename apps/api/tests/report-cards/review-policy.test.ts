import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { claimerOf, effectiveApprovals, isSelfReview, assertSeparation, cleanClarification, REPORT_CARD_SETTING_DEFS, STRICT_SEPARATION_SETTING } from "../../src/modules/report-cards/domain/review-policy";
import { SETTING_BY_KEY, validateSettingsRegistry } from "../../src/foundation/settings.registry";

const at = (id: string, action: string, actorId: string | null, refersToActionId: string | null = null) => ({ id, action, actorId, refersToActionId, createdAt: new Date() });

describe("report-level review policy (pure)", () => {
	it("the claimer is the actor of the latest claim, and nobody before a claim", () => {
		assert.equal(claimerOf([at("1", "submit", "a")]), null);
		assert.equal(claimerOf([at("1", "claim", "b"), at("2", "claim", "c")]), "c");
	});

	it("only approvals that no invalidate refers to are effective", () => {
		const list = [at("1", "approve", "b"), at("2", "approve", "c"), at("3", "invalidate", "d", "1")];
		assert.deepEqual(effectiveApprovals(list).map(a => a.id), ["2"]);
		assert.deepEqual(effectiveApprovals([]), []);
	});

	it("strict separation blocks only the submitter; the default allows and flags", () => {
		assert.equal(isSelfReview("a", "a"), true);
		assert.equal(isSelfReview("a", "b"), false);
		assert.equal(isSelfReview(null, "a"), false);
		assert.doesNotThrow(() => assertSeparation(false, "a", "a", "approve"));
		assert.doesNotThrow(() => assertSeparation(true, "a", "b", "approve"));
		assert.throws(() => assertSeparation(true, "a", "a", "approve"), /different person/);
	});

	it("a clarification message is trimmed, non-empty and bounded", () => {
		assert.equal(cleanClarification("  hi "), "hi");
		assert.throws(() => cleanClarification(" "), (e: any) => e.code === "REPORT_CARD_REASON_REQUIRED");
		assert.throws(() => cleanClarification("x".repeat(2001)), (e: any) => e.code === "REPORT_CARD_MESSAGE_TOO_LONG");
	});

	it("the separation setting is registered, off by default, and the registry stays valid", () => {
		const def = SETTING_BY_KEY.get(STRICT_SEPARATION_SETTING)!;
		assert.deepEqual([def.kind, def.default, REPORT_CARD_SETTING_DEFS.length], ["boolean", false, 1]);
		assert.deepEqual(validateSettingsRegistry(), []);
	});
});
