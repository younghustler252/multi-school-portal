import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/* The CI failure reporter, run on REAL node --test output from a throwaway failing test (never part of the suite). */
const SCRIPT = join(process.cwd(), "../../.github/scripts/report-test-failures.sh");

function report(log: string) {
    const dir = mkdtempSync(join(tmpdir(), "ci-report-"));
    writeFileSync(join(dir, "log"), log);
    const r = spawnSync("bash", [SCRIPT, join(dir, "log")], { encoding: "utf8", env: { ...process.env, GITHUB_STEP_SUMMARY: join(dir, "summary") } });
    assert.equal(r.status, 0, r.stderr);
    return { command: r.stdout.trim(), summary: readFileSync(join(dir, "summary"), "utf8") };
}

function failingRun(reporter: string): string {
    const dir = mkdtempSync(join(tmpdir(), "ci-fail-"));
    writeFileSync(join(dir, "f.test.js"), `require("node:test")("controlled failure: a, b :: ::warning::x", () => require("node:assert").equal(1, 2));`);
    const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;               // otherwise the child reports to this runner
    return spawnSync(process.execPath, ["--test", `--test-reporter=${reporter}`, join(dir, "f.test.js")], { encoding: "utf8", env }).stdout;
}

describe("CI test-failure report", () => {
    it("puts the failing name and totals in the summary, and nothing from the output into the command", () => {
        const { command, summary } = report(failingRun("spec"));
        assert.equal(command, "::error title=API tests failed::Failing tests are listed in the job summary and the job log.");
        assert.match(summary, /controlled failure: a, b/);
        assert.match(summary, /fail 1/);
        for (const line of summary.split("\n").slice(2)) assert.ok(line === "" || line.startsWith("    "), line);
    });

    it("says so, with a static message, when the output format is not recognised or empty", () => {
        for (const log of [failingRun("tap"), "", "something else ::error::injected"]) {
            const { command, summary } = report(log);
            assert.equal(command, "::error title=API tests failed::Could not extract the failing tests. See the job log of the API tests step.");
            assert.match(summary, /could not be extracted/);
        }
    });
});
