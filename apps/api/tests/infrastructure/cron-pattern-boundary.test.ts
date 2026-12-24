import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/*
| CRON-PARSER EXPOSURE BOUNDARY (Issue #157, GHSA-r9w7-75q6-r884)
| BullMQ 5 parses cron patterns with cron-parser 4.9.0 (vulnerable until 5.10.1). The exposure is only
| reachable if an untrusted string becomes a BullMQ cron `pattern`. This test reads the source (no database,
| no Redis, no installed packages) and fails if that boundary moves:
|   - every job scheduler call is in the reviewed list below, with a literal pattern or a numeric `every`;
|   - nothing calls cron-parser directly, and no job option sets `repeat` / `cron`;
|   - no per-job `repeat` is passed to `.add()` / `.addBulk()`.
| A new scheduler site, or a non-literal pattern, fails here and needs a security review first.
*/
const SRC = join(process.cwd(), "src");
function walk(dir: string, out: string[] = []): string[] {
    for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) { if (name !== "generated" && name !== "node_modules") walk(p, out); }
        else if (/\.(ts|tsx)$/.test(name)) out.push(p);
    }
    return out;
}
const FILES = walk(SRC);
const rel = (f: string) => f.slice(process.cwd().length + 1).split("\\").join("/");
// Comments and the repo's `|` banner lines are removed so prose cannot hide or fake a call.
const code = (f: string) => readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\//g, " ").split("\n").filter(l => !l.trim().startsWith("//") && !l.trim().startsWith("|")).join("\n");

/** The text of one call's argument list, from just after "(" to its matching ")". */
function callArgs(src: string, openParen: number): string {
    let depth = 0;
    for (let i = openParen; i < src.length; i++) {
        if (src[i] === "(") depth++;
        else if (src[i] === ")" && --depth === 0) return src.slice(openParen + 1, i);
    }
    return src.slice(openParen + 1);
}

const REVIEWED: Record<string, { pattern?: string; every?: string }> = {
    "src/infrastructure/jobs/queues/automation.queue.ts":          { pattern: "*/5 * * * *" },
    "src/infrastructure/jobs/queues/billing.queue.ts":             { pattern: "5 * * * *" },
    "src/infrastructure/jobs/queues/event-reminders.queue.ts":     { pattern: "*/5 * * * *" },
    "src/infrastructure/jobs/queues/ledger-integrity.queue.ts":    { pattern: "30 2 * * *" },
    "src/infrastructure/jobs/queues/recurring-expenses.queue.ts":  { pattern: "0 5 * * *" },
    "src/infrastructure/jobs/queues/school-lifecycle.queue.ts":    { pattern: "0 3 * * *" },
    "src/infrastructure/jobs/queues/term-lifecycle.queue.ts":      { pattern: "0 7 * * *" },
    "src/infrastructure/jobs/queues/audit-outbox.queue.ts":        { every: "60_000" },
    "src/infrastructure/jobs/queues/webhook-retry.queue.ts":       { every: "60_000" },
    "src/infrastructure/jobs/schedulers/payment-reconciliation.scheduler.ts": { every: "60 * 1000" },
    "src/infrastructure/jobs/queues/invite-reconciliation.queue.ts": { every: "60_000" },
};

/** Reviewed ahead of the branch that adds them (#150). Absent is allowed; present must match the entry above exactly. Empty this once merged. */
const MAY_BE_ABSENT = new Set(["src/infrastructure/jobs/queues/invite-reconciliation.queue.ts"]);

type Schedule = { pattern?: string; every?: string };

/** Every upsertJobScheduler call site in the given sources, each required to carry one literal pattern or numeric interval. */
function schedulerSites(sources: [string, string][]): Record<string, Schedule> {
    const found: Record<string, Schedule> = {};
    for (const [file, src] of sources) {
        for (const m of src.matchAll(/\.upsertJobScheduler\s*\(/g)) {
            const args = callArgs(src, m.index! + m[0].length - 1);
            const pattern = args.match(/\bpattern\s*:\s*(["'`])([^"'`$]*)\1\s*[,}]/)?.[2];   // a plain literal, no ${}
            const every = args.match(/\bevery\s*:\s*([0-9_ *]+?)\s*[,}]/)?.[1];              // digits, _ and * only
            const bad = args.match(/\b(pattern|every)\s*:/g) ?? [];
            assert.equal(bad.length, 1, `${file}: expected exactly one of pattern/every in the schedule, got ${bad.length}`);
            assert.ok(pattern !== undefined || every !== undefined, `${file}: pattern/every is not a literal`);
            found[file] = pattern !== undefined ? { pattern } : { every };
        }
    }
    return found;
}

function assertReviewed(found: Record<string, Schedule>): void {
    const expected = Object.fromEntries(Object.entries(REVIEWED).filter(([file]) => file in found || !MAY_BE_ABSENT.has(file)));
    assert.deepEqual(found, expected);
}

const sourceFiles = (): [string, string][] => FILES.map(f => [rel(f), code(f)]);

describe("cron-parser exposure boundary (BullMQ 5 / cron-parser 4.9.0)", () => {
    it("the only job-scheduler call sites are the reviewed files, each with a literal pattern or numeric interval", () => {
        assertReviewed(schedulerSites(sourceFiles()));
    });

    it("detects a new scheduler site, and a changed schedule in the not-yet-merged one", () => {
        const added: [string, string] = ["src/new.queue.ts", `q.upsertJobScheduler("n", { every: 1000 }, {});`];
        assert.throws(() => assertReviewed(schedulerSites([...sourceFiles(), added])), assert.AssertionError);
        const changed: [string, string] = [[...MAY_BE_ABSENT][0], `q.upsertJobScheduler("n", { every: 1 }, {});`];
        assert.throws(() => assertReviewed(schedulerSites([...sourceFiles().filter(([f]) => f !== changed[0]), changed])), assert.AssertionError);
    });

    it("every literal cron pattern is a plain 5-field expression", () => {
        for (const [file, s] of Object.entries(REVIEWED)) {
            if (s.pattern) assert.match(s.pattern, /^[0-9*/,-]+( [0-9*/,-]+){4}$/, file);
        }
    });

    it("nothing parses cron directly and no job option carries a repeat or cron setting", () => {
        const offenders: string[] = [];
        for (const f of FILES) {
            const src = code(f);
            if (/cron-parser|CronExpressionParser|parseExpression\s*\(/.test(src)) offenders.push(`${rel(f)}: direct cron-parser use`);
            if (/getRepeatableJobs|removeRepeatable|repeatStrategy/.test(src)) offenders.push(`${rel(f)}: legacy repeatable-job API`);
            if (/from\s*["']bullmq["']/.test(src) && /\b(repeat|cron)\s*:/.test(src)) offenders.push(`${rel(f)}: repeat/cron option in a bullmq file`);
        }
        assert.deepEqual(offenders, []);
    });

    it("per-request job adds (.add / .addBulk) never set repeat, delay-by-input or a pattern", () => {
        const offenders: string[] = [];
        for (const f of FILES) {
            const src = code(f);
            if (!/from\s*["']bullmq["']|\bcreateQueue\s*\(/.test(src)) continue;      // producers build queues with createQueue()
            for (const m of src.matchAll(/\.(add|addBulk)\s*\(/g)) {
                if (/\b(repeat|pattern|cron|every)\s*:/.test(callArgs(src, m.index! + m[0].length - 1))) offenders.push(`${rel(f)}: ${m[1]} sets a schedule option`);
            }
        }
        assert.deepEqual(offenders, []);
    });
});
