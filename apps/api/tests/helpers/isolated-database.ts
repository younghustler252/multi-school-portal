/*
| A throwaway, migrated public database next to the shared test database, for tests whose code reads or changes WHOLE tables
| (the real worker process, the invitation reconciliation sweep). Test files run in parallel, so such code must never reach the shared one.
*/
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "pg";
import { assertDisposableTarget } from "../../scripts/lib/disposable-database";

/** Databases created by this process, by exact URL. The test-database guard accepts these and nothing else beyond its fixed list. */
export const createdHere = new Set<string>();

const sql = async (url: string, text: string) => {
    const c = new Client({ connectionString: url }); await c.connect();
    try { await c.query(text); } finally { await c.end(); }
};

export async function createIsolatedDatabase(adminUrl: string, prefix: string): Promise<{ url: string; drop: () => Promise<void> }> {
    assertDisposableTarget(adminUrl);   // only ever next to an approved disposable database
    const name = `${prefix}_${randomBytes(4).toString("hex")}`;
    const u = new URL(adminUrl); u.pathname = `/${name}`;
    const url = u.toString();
    const drop = () => (createdHere.delete(url), sql(adminUrl, `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`));
    await sql(adminUrl, `CREATE DATABASE "${name}"`);
    try {
        const dir = join(process.cwd(), "prisma", "migrations");
        for (const m of readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort()) {
            await sql(url, readFileSync(join(dir, m, "migration.sql"), "utf8"));
        }
    } catch (err) { await drop(); throw err; }
    createdHere.add(url);
    return { url, drop };
}
