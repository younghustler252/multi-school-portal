/* Run as a child process by test-database-cleanup.test.ts: every test passes, only the teardown fails. */
import { describe, it, after } from "node:test";
import { cleanupAll } from "./cleanup";

describe("teardown that cannot finish", () => {
    after(() => cleanupAll(
        [{ label: "drop one", run: async () => { throw new Error("INJECTED"); } }, { label: "drop two", run: async () => { console.log("SECOND STEP RAN"); } }],
        async () => ["schema one"],
    ));
    it("passes", () => {});
});
