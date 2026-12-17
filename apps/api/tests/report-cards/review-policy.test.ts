import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { effectiveClaim, assignmentHistory, mayReview, mayManageReviews, reviewerIneligibleReason, claimerOf, effectiveApprovals, isSelfReview, assertSeparation, cleanClarification, REPORT_CARD_SETTING_DEFS, STRICT_SEPARATION_SETTING } from "../../src/modules/report-cards/domain/review-policy";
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

	it("a reassign replaces the claim it refers to: the paired claim is in force, earlier claims stay in the history", () => {
		const list = [at("1", "claim", "b"), at("2", "reassign", "m", "1"), at("3", "claim", "c", "2"), at("4", "reassign", "m", "3"), at("5", "claim", "b", "4")];
		assert.equal(effectiveClaim(list)?.id, "5");
		assert.equal(claimerOf(list), "b");
		assert.deepEqual(assignmentHistory(list).map(h => [h.reviewerId, h.via]), [["b", "claim"], ["c", "reassign"], ["b", "reassign"]]);
		assert.equal(claimerOf(list.slice(0, 3)), "c");
		assert.equal(effectiveClaim([]), null);
	});

	const acc = (o: { id?: string; persona?: string; can?: boolean; scope?: string; branches?: string[] }) => ({
		userId: o.id ?? "u", explicitScopeOf: (k: string) => (o.can ?? true) ? (o.scope ?? "ALL") : null, persona: o.persona ?? "STAFF", can: () => o.can ?? true, scopeOf: () => o.scope ?? "ALL",
		canActInBranch: (_p: string, b: string) => (o.branches ?? []).includes(b),
	}) as any;

	it("review is school-wide: only an ALL-scope grant counts; BRANCH, ASSIGNED and OWN never do, even for the person's own branch", () => {
		assert.equal(mayReview(acc({})), true);
		for (const scope of ["BRANCH", "ASSIGNED", "OWN"]) assert.equal(mayReview(acc({ scope, branches: ["b1"] })), false, scope);
		assert.equal(mayReview(acc({ can: false })), false);
		assert.equal(mayManageReviews(acc({})), true);
		for (const scope of ["BRANCH", "ASSIGNED", "OWN"]) assert.equal(mayManageReviews(acc({ scope, branches: ["b1"] })), false, scope);
	});

	it("an eligible reviewer is verified staff with the review permission at ALL scope; strict separation also excludes the submitter", () => {
		const ok = { userId: "u", access: acc({}) };
		assert.equal(reviewerIneligibleReason(ok, false, "s"), null);
		assert.match(reviewerIneligibleReason({ userId: "x", access: acc({}) }, false, "s") ?? "", /verified/);
		assert.match(reviewerIneligibleReason({ userId: "u", access: acc({ persona: "GUARDIAN" }) }, false, "s") ?? "", /staff/);
		assert.match(reviewerIneligibleReason({ userId: "u", access: acc({ can: false }) }, false, "s") ?? "", /permission/);
		assert.match(reviewerIneligibleReason({ userId: "u", access: acc({ scope: "BRANCH" }) }, false, "s") ?? "", /ALL scope/);
		assert.equal(reviewerIneligibleReason({ userId: "s", access: acc({ id: "s" }) }, false, "s"), null);
		assert.match(reviewerIneligibleReason({ userId: "s", access: acc({ id: "s" }) }, true, "s") ?? "", /different person/);
	});
});
