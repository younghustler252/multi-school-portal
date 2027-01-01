// R5.2 S6.1 (owner decision A2): the read-model persistence layer is reachable only from the designated S6 refresh and platform-read
// modules. Static tests; no database. The scanner is itself tested against synthetic offending files so a green result means something.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { ALLOWED_DIRS, API_ROOT, PERSISTENCE_IMPLEMENTATION, READ_MODEL_DIR, scanTree, stripComments, violationsFor } from "./read-model-boundary";

const A = "src/modules/analytics";
// Every access path the owner named as prohibited, plus the neighbours that sit next to them.
const PROHIBITED_PATHS = [
    `${A}/routes/analytics.routes.ts`,                       // school-realm routes
    `${A}/controllers/analytics.controller.ts`,              // school-realm controller
    `${A}/usecases/analytics-export.usecase.ts`,             // tenant analytics export
    `${A}/analytics.container.ts`,                           // container: must not register the read model yet
    `${A}/tenant-aggregation/tenant-aggregator.ts`,          // tenant exports/aggregation
    `${A}/routes/analytics.platform.routes.ts`,              // unrelated platform module (S3/S4 routes)
    `${A}/usecases/platform-metrics.usecases.ts`,            // unrelated platform module
    `${A}/repositories/platform-metrics.repository.impl.ts`, // unrelated platform module
];
/** Relative specifier from `file` to a file in the read-model directory, as the file itself would have to write it. */
const specFrom = (file: string, leaf: string) => { const r = relative(dirname(file), `${A}/read-model/${leaf}`); return r.startsWith(".") ? r : `./${r}`; };
const offenders = (file: string): Array<[string, string]> => [
    ["relative import", `import { readModelStore } from "${specFrom(file, "read-model.persistence")}";`],
    ["relative import of constants", `import { METRIC_KEY_PATTERN } from "${specFrom(file, "read-model.constants")}";`],
    ["dynamic import", `const m = await import("${specFrom(file, "read-model.persistence")}");`],
    ["require", `const m = require("${specFrom(file, "read-model.persistence")}");`],
    ["re-export", `export * from "${specFrom(file, "read-model.persistence")}";`],
    ["Prisma delegate", `await prisma.analyticsSchoolMetric.findMany();`],
    ["Prisma run delegate", `await prisma.analyticsRefreshRun.count();`],
    ["raw SQL table", "await prisma.$queryRaw`SELECT * FROM \"AnalyticsSchoolMetric\"`;"],
];
const PRISMA_DELEGATE = "await prisma.analyticsSchoolMetric.findMany();";

describe("read-model import boundary (A2)", () => {
    it("the real production tree has no importer or direct user outside the read-model directory and the approved S6 modules", () => {
        assert.deepEqual(scanTree(), {});
    });

    for (const p of PROHIBITED_PATHS) {
        it(`prohibited path exists and is clean: ${p}`, () => {
            const full = join(API_ROOT, p);
            assert.ok(existsSync(full), `${p} should exist; update this list if it was renamed`);
            assert.deepEqual(violationsFor(p, readFileSync(full, "utf8")), []);
        });
        for (const [label, code] of offenders(p)) {
            it(`${p} would be flagged for a ${label}`, () => {
                assert.ok(violationsFor(p, code).length > 0, `${label} in ${p} must be reported`);
            });
        }
    }

    it("the scanner flags the same code in a brand-new unrelated platform module and in a tenant-realm file", () => {
        for (const f of [`${A}/usecases/new-platform-thing.usecase.ts`, "src/modules/billing/billing.routes.ts", `${A}/tenant-aggregation/new.ts`, "scripts/some-script.ts"]) {
            assert.ok(violationsFor(f, offenders(f)[0][1]).length > 0, f);
        }
    });

    it("imports are resolved by path, not by text: a deeper relative path and an aliased spelling are both caught", () => {
        assert.ok(violationsFor("src/modules/platform/x.ts", `import a from "../analytics/read-model/read-model.persistence";`).length > 0);
        assert.ok(violationsFor(`${A}/usecases/x.ts`, `import a from "./../read-model";`).length > 0);
    });

    it("only the approved directories pass, and look-alike directories do not", () => {
        for (const ok of [`${A}/refresh/refresh.worker.ts`, `${A}/platform-read/platform-read.repository.ts`]) {
            assert.deepEqual(violationsFor(ok, `import { readModelStore } from "../read-model/read-model.persistence"; readModelStore().metrics;`), [], ok);
        }
        for (const bad of [`${A}/refresh-helpers/x.ts`, `${A}/platform-read-extra/x.ts`, `${A}/refresh.ts`, "src/modules/refresh/x.ts"]) {
            assert.ok(violationsFor(bad, PRISMA_DELEGATE).length > 0, bad);
        }
    });

    it("mentions in comments are not violations, so documentation cannot trip the check", () => {
        assert.deepEqual(violationsFor(`${A}/usecases/x.ts`, `// see read-model/read-model.persistence and AnalyticsSchoolMetric\n/* analyticsRefreshRun */\nconst a = 1;`), []);
    });

    describe("inside the read-model directory only the persistence implementation is exempt", () => {
        const RM = `${A}/read-model`;
        const USE_DELEGATES = "export const m = (c: any) => [c.analyticsSchoolMetric, c.analyticsRefreshRun];";
        it("the exemption list is exactly the persistence file and the two consumer directories", () => {
            assert.equal(PERSISTENCE_IMPLEMENTATION, `${RM}/read-model.persistence.ts`);
            assert.deepEqual([...ALLOWED_DIRS], [`${A}/refresh`, `${A}/platform-read`]);
        });
        it("the persistence implementation may use the two delegates, the table names and import the generated public client type", () => {
            assert.deepEqual(violationsFor(`${RM}/read-model.persistence.ts`, USE_DELEGATES + ' await q`SELECT 1 FROM "AnalyticsSchoolMetric"`;'), []);
        });
        for (const f of ["new-file.ts", "read-model.constants.ts", "index.ts", "helpers/deep.ts", "read-model.persistence.test.ts", "read-model.persistence.impl.ts", "read-model.persistence.ts.ts"]) {
            it(`a file ${RM}/${f} cannot use the delegates, the models or the raw table names`, () => {
                assert.ok(violationsFor(`${RM}/${f}`, USE_DELEGATES).length > 0, "delegates");
                assert.ok(violationsFor(`${RM}/${f}`, "await q`SELECT * FROM \"AnalyticsRefreshRun\"`;").length > 0, "raw table");
            });
            it(`a file ${RM}/${f} cannot import the persistence implementation either`, () => {
                const spec = f.includes("/") ? "../read-model.persistence" : "./read-model.persistence";
                assert.ok(violationsFor(`${RM}/${f}`, `import { readModelStore } from "${spec}";`).length > 0);
            });
        }
        it("read-model.constants.ts is not an unrestricted importer (it may not even import the persistence file)", () => {
            assert.ok(violationsFor(`${RM}/read-model.constants.ts`, `import { readModelStore } from "./read-model.persistence";`).length > 0);
        });
        it("the two consumer directories stay allowed, similarly named directories stay denied", () => {
            for (const ok of [`${A}/refresh/a.ts`, `${A}/refresh/deep/b.ts`, `${A}/platform-read/a.ts`]) assert.deepEqual(violationsFor(ok, USE_DELEGATES), [], ok);
            for (const bad of [`${A}/refresh-x/a.ts`, `${A}/refreshing/a.ts`, `${A}/platform-reader/a.ts`, `${A}/platform-read-model/a.ts`, `${A}/read-model-extra/a.ts`, `${A}/read-model2/a.ts`, `${A}/platform/refresh/a.ts`]) assert.ok(violationsFor(bad, USE_DELEGATES).length > 0, bad);
        });
        it("the real read-model directory contains exactly the two known files, and only the persistence one touches the delegates", () => {
            const files = (readdirSync(join(API_ROOT, RM), { recursive: true }) as string[]).sort();
            assert.deepEqual(files, ["read-model.constants.ts", "read-model.persistence.ts"]);
            assert.deepEqual(violationsFor(`${RM}/read-model.constants.ts`, readFileSync(join(API_ROOT, RM, "read-model.constants.ts"), "utf8")), []);
        });
    });

    it("inside the read-model directory only the persistence file touches the Prisma delegates; the constants file is dependency-free", () => {
        const constants = readFileSync(join(API_ROOT, READ_MODEL_DIR, "read-model.constants.ts"), "utf8");
        assert.doesNotMatch(constants, /^\s*import\s/m);
        assert.doesNotMatch(stripComments(constants), /analyticsSchoolMetric|analyticsRefreshRun|prisma/i);
        const persistence = readFileSync(join(API_ROOT, READ_MODEL_DIR, "read-model.persistence.ts"), "utf8");
        const imports = [...persistence.matchAll(/from\s+["']([^"']+)["']/g)].map(m => m[1]);
        assert.deepEqual(imports, ["../../../generated/public/client"], "persistence imports only the type of the public Prisma client: no tenant client, no pool, no context");
    });

    it("the read model is not exposed by any route, container or barrel (no file outside the directory mentions it at all)", () => {
        assert.deepEqual(scanTree(), {});
        assert.ok(!existsSync(join(API_ROOT, A, "index.ts")));
    });
});
