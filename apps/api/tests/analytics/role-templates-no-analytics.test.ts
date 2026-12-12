/* R5.1 Part 1 introduces NO role-template grants. Parts 2 and 3 add reviewed, owner-approved grants and update this test with
   the exact template/key/scope entries (and the matching Events guard entries) in the same PR. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ROLE_TEMPLATES } from "../../src/foundation/role-templates.registry";

describe("role templates carry no analytics grants (Part 1)", () => {
    it("no template grants any analytics.* or platform.analytics.* key", () => {
        const offenders = ROLE_TEMPLATES.flatMap(t => t.permissions.filter(p => /^(platform\.)?analytics\./.test(p.key)).map(p => `${t.key}:${p.key}:${p.scope}`));
        assert.deepEqual(offenders, []);
    });
});
