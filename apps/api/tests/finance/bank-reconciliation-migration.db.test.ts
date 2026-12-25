/* R3.2 Part 2 (Issue #151): verification of tenant migration 20261027090000_bank_reconciliation on REAL PostgreSQL.
     1. forward on an EMPTY tenant schema: adds exactly the intended objects and changes nothing that existed;
     2. the documented rollback restores the pre-migration schema EXACTLY (catalog snapshots compared), and forward again restores the migrated one;
     3. on a POPULATED schema (real ledger journals, a statement and a match made through the module): rollback leaves every ledger row untouched, forward re-applies, foreign keys to the
        existing journal lines are enforced, and the module works end to end on the existing journals afterwards;
     4. the migration is atomic: a failure part-way leaves none of its objects behind.
   The rollback SQL below is the one documented in docs/backend/modules/bank-reconciliation.md. Runs only with TEST_DATABASE_URL (CI fails instead of skipping). */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Pool } from "pg";
import { dbTestsEnabled, skipReason, testDatabaseUrl } from "../helpers/test-database";
import { reconWorld, Recon, d } from "../helpers/bank-recon-fixture";

if (process.env.CI && !dbTestsEnabled) throw new Error("CI must provide TEST_DATABASE_URL: the bank reconciliation migration tests must not be skipped there");

const MIGRATION = "20261027090000_bank_reconciliation";
const dir = join(process.cwd(), "prisma", "tenant-migrations");
const all = () => readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort();
const sqlOf = (name: string) => readFileSync(join(dir, name, "migration.sql"), "utf8");

/** The documented rollback: drops only what the migration created (children first). All reconciliation data (statements, lines, matches, sign-offs) is lost; ledger data is untouched. */
export const ROLLBACK_SQL = `
DROP TABLE "BankMatchedJournalLine";
DROP TABLE "BankReconciliation";
DROP TABLE "BankStatementLine";
DROP TABLE "BankMatchGroup";
DROP TABLE "BankStatement";
DROP TYPE "BankMatchKind";
`;

describe("bank reconciliation migration on PostgreSQL", { skip: dbTestsEnabled ? false : skipReason }, () => {
    const pool = new Pool({ connectionString: testDatabaseUrl, max: 4 });
    const schemas: string[] = [];
    const run = async <T>(schema: string, fn: (q: (sql: string, ...p: unknown[]) => Promise<any[]>) => Promise<T>): Promise<T> => {
        const c = await pool.connect();
        try { await c.query(`SET search_path TO "${schema}"`); return await fn(async (sql, ...p) => (await c.query(sql, p as any[])).rows); } finally { await c.query("RESET search_path"); c.release(); }
    };
    const makeSchema = async (upTo: "before" | "including") => {
        const name = `test_school_mig_${randomBytes(4).toString("hex")}`; schemas.push(name);
        await pool.query(`CREATE SCHEMA "${name}"`);
        const names = all(), cut = names.indexOf(MIGRATION); assert.ok(cut > 0, "the migration exists");
        await run(name, async q => { for (const m of names.slice(0, upTo === "before" ? cut : cut + 1)) await q(sqlOf(m)); });
        return name;
    };
    /** Everything structural about the schema, with the schema name removed so two schemas compare equal. */
    const snapshot = (schema: string) => run(schema, async q => {
        const strip = (s: string) => s.replace(new RegExp(`"?${schema}"?\\.`, "g"), "");
        const rows = [
            ...(await q(`SELECT 'table:' || c.relname AS x FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relkind = 'r'`, schema)),
            ...(await q(`SELECT 'col:' || c.relname || '.' || a.attname || ':' || format_type(a.atttypid, a.atttypmod) || ':' || CASE WHEN a.attnotnull THEN 'notnull' ELSE 'null' END || ':' || COALESCE(pg_get_expr(ad.adbin, ad.adrelid), '') AS x
                           FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
                          WHERE n.nspname = $1 AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped`, schema)),
            ...(await q(`SELECT 'idx:' || pg_get_indexdef(i.indexrelid) AS x FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1`, schema)),
            ...(await q(`SELECT 'con:' || c.conname || ':' || pg_get_constraintdef(c.oid) AS x FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace WHERE n.nspname = $1`, schema)),
            ...(await q(`SELECT 'type:' || t.typname || ':' || COALESCE((SELECT string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid = t.oid), '') AS x
                           FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = $1 AND t.typtype = 'e'`, schema)),
        ];
        return new Set(rows.map(r => strip(r.x as string)));
    });
    const minus = (a: Set<string>, b: Set<string>) => [...a].filter(x => !b.has(x)).sort();

    after(async () => { for (const s of schemas) await pool.query(`DROP SCHEMA IF EXISTS "${s}" CASCADE`); await pool.end(); });

    it("forward on an empty tenant schema adds exactly one enum, five tables, their 10 indexes and 8 foreign keys, and changes nothing that existed", async () => {
        const pre = await snapshot(await makeSchema("before")), fwd = await snapshot(await makeSchema("including"));
        assert.deepEqual(minus(pre, fwd), [], "nothing that existed before was changed or removed");
        const added = minus(fwd, pre);
        assert.deepEqual(added.filter(x => x.startsWith("table:")), ["table:BankMatchGroup", "table:BankMatchedJournalLine", "table:BankReconciliation", "table:BankStatement", "table:BankStatementLine"]);
        assert.deepEqual(added.filter(x => x.startsWith("type:")), ["type:BankMatchKind:AUTO,MANUAL,CREATED,CLEARED"]);
        const cons = added.filter(x => x.startsWith("con:")); assert.equal(cons.filter(x => /PRIMARY KEY/.test(x)).length, 5); assert.equal(cons.filter(x => /FOREIGN KEY/.test(x)).length, 8);
        const has = (frag: string) => assert.ok(added.some(x => x.includes(frag)), `expected ${frag}`);
        has('UNIQUE INDEX "BankStatement_ledgerAccountId_fileHash_key"'); has('UNIQUE INDEX "BankStatementLine_ledgerAccountId_dedupeKey_key"'); has('UNIQUE INDEX "BankReconciliation_ledgerAccountId_periodId_key"');
        has('BankStatementLine_statementId_fkey:FOREIGN KEY ("statementId") REFERENCES "BankStatement"(id) ON UPDATE CASCADE ON DELETE CASCADE');
        has('BankStatementLine_matchGroupId_fkey:FOREIGN KEY ("matchGroupId") REFERENCES "BankMatchGroup"(id) ON UPDATE CASCADE ON DELETE SET NULL');
        assert.ok(cons.some(x => /BankMatchedJournalLine_journalLineId_fkey.*REFERENCES "JournalLine"\(id\) ON UPDATE CASCADE ON DELETE RESTRICT/.test(x)), "a journal line that is matched cannot be deleted");
        assert.equal(added.filter(x => x.startsWith("idx:")).length, 15, "5 primary keys + 10 indexes");
    });

    it("the documented rollback restores the pre-migration schema exactly, and forward again restores the migrated one (a full cycle)", async () => {
        const pre = await snapshot(await makeSchema("before")); const s = await makeSchema("including"); const fwd = await snapshot(s);
        await run(s, async q => { await q("BEGIN"); await q(ROLLBACK_SQL); await q("COMMIT"); });
        assert.deepEqual([...(await snapshot(s))].sort(), [...pre].sort(), "after rollback the schema equals the pre-migration schema");
        await run(s, q => q(sqlOf(MIGRATION)));
        assert.deepEqual([...(await snapshot(s))].sort(), [...fwd].sort(), "after forward again it equals the migrated schema");
    });

    it("the migration is atomic: when it fails part-way (an object it needs to create already exists) none of its earlier objects are left behind, and nothing else is touched", async () => {
        const s = await makeSchema("before"); const pre = await snapshot(s);
        await run(s, q => q(`CREATE TABLE "BankReconciliation" (x int)`));             // the migration creates this table LAST among the tables
        await assert.rejects(() => run(s, q => q(sqlOf(MIGRATION))), /already exists/);
        const after = await snapshot(s);
        assert.deepEqual(minus(after, pre).filter(x => !x.includes("BankReconciliation")), [], "no table, index, constraint or enum of the failed migration remains");
        assert.equal(after.has("table:BankStatement"), false); assert.equal([...after].some(x => x.startsWith("type:BankMatchKind")), false);
    });

    it("running the migration twice fails cleanly and changes nothing (it is applied once, by the migration table)", async () => {
        const s = await makeSchema("including"); const fwd = await snapshot(s);
        await assert.rejects(() => run(s, q => q(sqlOf(MIGRATION))), /already exists/); assert.deepEqual([...(await snapshot(s))].sort(), [...fwd].sort());
    });

    describe("on a schema that already holds real ledger data", () => {
        let r: Recon;
        before(async () => { r = await reconWorld(); });
        after(async () => { await r.w.cleanup(); });
        const ledgerFingerprint = () => r.sql(`SELECT (SELECT count(*)::int FROM "LedgerAccount") AS accounts, (SELECT count(*)::int FROM "JournalEntry") AS entries, (SELECT count(*)::int FROM "JournalLine") AS lines,
                                                      (SELECT COALESCE(sum("debitKobo"), 0)::text FROM "JournalLine") AS debits, (SELECT COALESCE(sum("creditKobo"), 0)::text FROM "JournalLine") AS credits,
                                                      (SELECT md5(string_agg(id::text, ',' ORDER BY id)) FROM "JournalLine") AS ids`).then(x => x[0]);

        it("rollback leaves every ledger row untouched; forward re-applies; foreign keys to the existing journal lines hold; the module then works end to end on those journals", async () => {
            const a = await r.newAccount(), pid = await r.period(3);
            const j1 = await r.book(a, d(3, 10), 100_000n, "Fees received"); await r.book(a, d(3, 11), -25_000n, "Cheque 7");
            r.ok(await r.importCsv(a, [{ date: d(3, 10), desc: "Fees received", amount: "1000.00", bal: "1000.00" }])); const [line] = await r.bankLines(a); r.ok(await r.match(a, [line.id], [j1.lineId]));
            const before = await ledgerFingerprint(); assert.ok(before.lines >= 4);
            const schema = r.w.schemaName; const bankTables = async () => (await r.sql(`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = $1 AND table_name LIKE 'Bank%'`, schema))[0].n;
            assert.equal(await bankTables(), 5);

            await run(schema, async q => { await q("BEGIN"); await q(ROLLBACK_SQL); await q("COMMIT"); });
            assert.equal(await bankTables(), 0, "all five tables are gone"); assert.deepEqual(await ledgerFingerprint(), before, "ledger accounts, journals and lines are exactly as they were");

            await run(schema, q => q(sqlOf(MIGRATION)));
            assert.equal(await bankTables(), 5); assert.deepEqual(await ledgerFingerprint(), before);
            assert.equal((await r.counts(a)).statements, 0, "reconciliation data starts empty (the rollback discarded it, as documented)");
            await assert.rejects(() => r.sql(`INSERT INTO "BankMatchGroup" (id, "ledgerAccountId", kind, "createdById") VALUES ('g1', $1, 'MANUAL', 'u')`, a).then(() => r.sql(`INSERT INTO "BankMatchedJournalLine" ("journalLineId", "groupId") VALUES ('no-such-line', 'g1')`)), /foreign key|violates/i);
            await r.sql(`DELETE FROM "BankMatchGroup" WHERE id = 'g1'`);

            r.ok(await r.importCsv(a, [{ date: d(3, 10), desc: "Fees received", amount: "1000.00", bal: "1000.00" }])); const [again] = await r.bankLines(a); r.ok(await r.match(a, [again.id], [j1.lineId]));
            const s = r.j(r.ok(await r.summary(a, pid))); assert.equal(s.statementBalanceSource, "imported"); assert.equal(s.bookBalanceKobo, 75_000);
            await assert.rejects(() => r.sql(`DELETE FROM "JournalLine" WHERE id = $1`, j1.lineId), /foreign key|violates|immutable|not allowed|cannot/i);
        });
    });
});
