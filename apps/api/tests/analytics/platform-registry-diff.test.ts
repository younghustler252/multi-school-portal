import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PERMISSION_REGISTRY, permissionByKey, validatePermissionRegistry } from "../../src/foundation/permissions.registry";
import { ROLE_TEMPLATES } from "../../src/foundation/role-templates.registry";

/* R5.2.1 / S1 registry diff (owner decision OD-3). The registry sync has no dry-run mode and may not be run before the D3 gate, so
   this DB-free test proves the same thing from code: against a committed baseline of the registry at the base commit (aa470eb), S1
   adds EXACTLY ONE permission key, `platform.analytics.view`, and changes NO role template. Nothing here touches a database. */
const baseline = JSON.parse(readFileSync(join(__dirname, "fixtures", "registry-baseline-aa470eb.json"), "utf8")) as {
    keys: string[]; templates: Array<{ key: string; grantsAll: boolean; perms: string[] }>;
};
const KEY = "platform.analytics.view";
/* Added later by the Report Cards integration (#222). Listed exactly, so any other registry or template change still fails. */
const REPORT_CARD_KEYS = ["report_cards.export", "report_cards.review", "report_cards.review_manage", "report_cards.templates.manage"];
const REPORT_CARD_GRANTS: Record<string, string[]> = { principal: ["report_cards.review:ALL", "report_cards.review_manage:ALL"] };

describe("S1 registry diff against the base commit", () => {
    it("the registry is valid", () => assert.deepEqual(validatePermissionRegistry(), []));

    it("the only keys added are platform.analytics.view and the four Report Cards keys; none removed", () => {
        const now = new Set(PERMISSION_REGISTRY.map(p => p.key));
        const before = new Set(baseline.keys);
        assert.deepEqual([...now].filter(k => !before.has(k)).sort(), [KEY, ...REPORT_CARD_KEYS].sort());
        assert.deepEqual([...before].filter(k => !now.has(k)), []);
        assert.equal(PERMISSION_REGISTRY.length, baseline.keys.length + 1 + REPORT_CARD_KEYS.length);
    });

    it("platform.analytics.view: PLATFORM realm, analytics module, ALL scope only, STAFF only, sensitive (OD-1), no feature requirement", () => {
        const p = permissionByKey(KEY)!;
        assert.ok(p);
        assert.equal(p.realm, "PLATFORM");
        assert.equal(p.module, "analytics");
        assert.deepEqual([...p.scopes], ["ALL"]);
        assert.deepEqual([...p.personas], ["STAFF"]);
        assert.equal(p.isSensitive, true);
        assert.equal(p.requiresFeature, null);
    });

    it("role templates differ from the base commit only by the Principal's two report card review grants", () => {
        const now = ROLE_TEMPLATES.map(t => ({ key: t.key, grantsAll: t.grantsAll, perms: t.permissions.map(p => `${p.key}:${p.scope}`).sort() }));
        assert.deepEqual(now, baseline.templates.map(t => ({ ...t, perms: [...t.perms, ...(REPORT_CARD_GRANTS[t.key] ?? [])].sort() })));
    });

    it("no role template grants the new key (not even a grantsAll school template lists it)", () => {
        for (const t of ROLE_TEMPLATES) assert.equal(t.permissions.some(p => p.key === KEY), false, t.key);
    });

    it("the existing school analytics keys are untouched", () => {
        assert.deepEqual([...permissionByKey("analytics.view")!.scopes], ["ALL", "BRANCH", "ASSIGNED"]);
        assert.deepEqual([...permissionByKey("analytics.finance.view")!.scopes], ["ALL"]);
        assert.deepEqual([...permissionByKey("analytics.export")!.scopes], ["ALL", "BRANCH"]);
    });
});
