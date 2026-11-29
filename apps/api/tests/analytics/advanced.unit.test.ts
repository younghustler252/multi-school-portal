import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PUBLISHED_SHEET_STATUSES } from "../../src/modules/analytics/repositories/analytics-academics.repository.impl";
import { isVisibleToFamilies } from "../../src/modules/grades/domain/sheet.policy";
import { EXPORT_DEFS, isExportKey } from "../../src/modules/analytics/usecases/analytics-export.usecase";
import { AREA_RULES } from "../../src/modules/analytics/services/analytics-access.service";
import { ANALYTICS_EXPORT_KEYS } from "../../../../packages/contracts/src/analytics";

describe("advanced analytics rules that must not drift", () => {
    it("the statuses analytics counts as published are exactly the grades module's rule for what families may see", () => {
        for (const status of ["draft", "submitted", "approved", "published", "locked"] as const)
            assert.equal((PUBLISHED_SHEET_STATUSES as readonly string[]).includes(status), isVisibleToFamilies(status), status);
    });
    it("the export keys in the API and in the shared contracts are the same list", () => {
        assert.deepEqual(Object.keys(EXPORT_DEFS).sort(), [...ANALYTICS_EXPORT_KEYS].sort());
    });
    it("every export maps to a real report area, and finance exports map to the finance area", () => {
        for (const [key, def] of Object.entries(EXPORT_DEFS)) assert.ok(AREA_RULES[def.area], key);
        assert.equal(EXPORT_DEFS["finance-summary"].area, "finance");
        assert.equal(EXPORT_DEFS["finance-collections"].area, "finance");
    });
    it("an unknown export key is not an export (no prototype tricks)", () => {
        for (const k of ["nope", "__proto__", "constructor", "toString", ""]) assert.equal(isExportKey(k), false, k);
    });
    it("finance is the only area that needs the finance permission; exports need their own", () => {
        assert.equal(AREA_RULES.finance.permission, "analytics.finance.view");
        assert.equal(AREA_RULES.export.permission, "analytics.export");
        for (const a of ["overview", "students", "enrolments", "staff", "attendance", "attendance_advanced", "academics"] as const) assert.equal(AREA_RULES[a].permission, "analytics.view", a);
    });
});
