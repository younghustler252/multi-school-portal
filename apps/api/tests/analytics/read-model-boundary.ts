// R5.2 S6.1: import-boundary scanner for the read-model persistence layer (owner decision A2). Pure functions, no I/O except listing files.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, dirname, sep } from "node:path";

export const API_ROOT = resolve(__dirname, "../..");
export const READ_MODEL_DIR = "src/modules/analytics/read-model";
/** The only directories allowed to use the read model: the S6.3 refresh module and the S6.4 platform-read module. Both now exist (S6.3 / S6.4). */
export const ALLOWED_DIRS = ["src/modules/analytics/refresh", "src/modules/analytics/platform-read"] as const;
/** The one file exempt inside the read-model directory: the persistence implementation, which holds the two Prisma delegates. Nothing else there is exempt. */
export const PERSISTENCE_IMPLEMENTATION = `${READ_MODEL_DIR}/read-model.persistence.ts`;

/** Names that identify the persistence layer in code: Prisma delegates, model/type names and the raw-SQL table names. */
const PERSISTENCE_NAMES = /\b(analyticsSchoolMetric|analyticsRefreshRun|AnalyticsSchoolMetric|AnalyticsRefreshRun)\b/;
const IMPORT_SPEC = /(?:\bfrom|\bimport|\brequire)\s*\(?\s*["']([^"']+)["']/g;

export function stripComments(src: string): string {
    return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

const norm = (p: string) => p.split(sep).join("/");
const isUnder = (file: string, dir: string) => file === dir || file.startsWith(dir + "/");

export function isAllowedImporter(relFile: string): boolean {
    const f = norm(relFile);
    return f === PERSISTENCE_IMPLEMENTATION || ALLOWED_DIRS.some(d => isUnder(f, d));
}

/** Returns the violations for one file. `relFile` is relative to apps/api and uses either separator. */
export function violationsFor(relFile: string, source: string): string[] {
    const file = norm(relFile);
    if (isAllowedImporter(file)) return [];
    const code = stripComments(source);
    const out: string[] = [];
    for (const m of code.matchAll(IMPORT_SPEC)) {
        const spec = m[1];
        if (!spec.startsWith(".")) { if (/analytics\/read-model/.test(spec)) out.push(`imports ${spec}`); continue; }
        const target = norm(relative(API_ROOT, resolve(API_ROOT, dirname(file), spec)));
        if (isUnder(target, READ_MODEL_DIR)) out.push(`imports ${spec}`);
    }
    const name = code.match(PERSISTENCE_NAMES);
    if (name) out.push(`references ${name[1]}`);
    return out;
}

function walk(dir: string, acc: string[] = []): string[] {
    for (const e of readdirSync(dir)) {
        const p = join(dir, e);
        if (statSync(p).isDirectory()) walk(p, acc);
        else if (p.endsWith(".ts")) acc.push(p);
    }
    return acc;
}

/** Scans production code: src (minus the committed generated clients) and scripts. Tests are out of scope on purpose. */
export function scanTree(): Record<string, string[]> {
    const res: Record<string, string[]> = {};
    for (const top of ["src", "scripts"]) {
        for (const f of walk(join(API_ROOT, top))) {
            const rel = norm(relative(API_ROOT, f));
            if (isUnder(rel, "src/generated")) continue;
            const v = violationsFor(rel, readFileSync(f, "utf8"));
            if (v.length) res[rel] = v;
        }
    }
    return res;
}
