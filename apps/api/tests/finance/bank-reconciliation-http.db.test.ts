/* R3.2 Part 2 (Issue #151, REM-058 + the behaviours of REM-052/054/055/056/057): the ACTUAL Express routes on a real PostgreSQL tenant schema.
   Real middleware (auth, tenant resolution by Host, RBAC with ALL/OWN scopes, the `finance.bank_reconciliation` plan feature gate, validation, error handler), real controllers,
   real repositories and the real PostingService. Nothing is mocked. Runs only with TEST_DATABASE_URL (CI fails instead of skipping). */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { dbTestsEnabled, skipReason } from "../helpers/test-database";
import { reconWorld, Recon, d, PERM } from "../helpers/bank-recon-fixture";
import { BANK_RECONCILIATION_PERMISSIONS } from "../../src/modules/bank-reconciliation/bank-reconciliation.permissions";
import { dedupeKeyFor } from "../../src/modules/bank-reconciliation/domain/bank-lines";

if (process.env.CI && !dbTestsEnabled) throw new Error("CI must provide TEST_DATABASE_URL: the bank reconciliation tests must not be skipped there");

describe("bank reconciliation over HTTP on PostgreSQL (REM-058)", { skip: dbTestsEnabled ? false : skipReason }, () => {
    let r: Recon;
    before(async () => { r = await reconWorld(); });
    after(async () => { await r.w.cleanup(); });

    describe("gates", () => {
        it("no token is 401; an unknown school host is refused; the plan feature switch gives 403 for everyone, even the all-powerful admin, until it is back on", async () => {
            const noToken = await r.req("GET", "/accounts", null); assert.equal(noToken.status, 401);
            const wrongHost = await r.w.request("GET", "/finance/reconciliation/accounts", { token: r.P.admin.token, host: "no-such-school.localhost" }); assert.ok([400, 401, 403, 404].includes(wrongHost.status), String(wrongHost.status));
            assert.equal((await r.req("GET", "/accounts", r.P.admin)).status, 200);
            await r.entitle(r.w.schoolId, false);
            try {
                for (const [m, p] of [["GET", "/accounts"], ["GET", "/summary?accountId=x&periodId=y"], ["POST", "/statements"], ["POST", "/reconciliations"]] as const) {
                    const res = await r.req(m, p, r.P.admin, m === "POST" ? {} : undefined); assert.equal(res.status, 403, `${m} ${p}`); assert.equal(res.body.success, false);
                }
            } finally { await r.entitle(r.w.schoolId, true); }
            assert.equal((await r.req("GET", "/accounts", r.P.admin)).status, 200);
        });

        it("permission separation: each persona may do exactly what its permission allows, and a persona with none may do nothing; the catalog offers these permissions to STAFF at ALL scope only", async () => {
            const a = await r.newAccount(), pid = await r.period(2);
            const routes: { m: string; p: string; body?: unknown; need: string }[] = [
                { m: "GET", p: "/accounts", need: "view" }, { m: "GET", p: "/statements", need: "view" }, { m: "GET", p: `/bank-lines?accountId=${a}`, need: "view" }, { m: "GET", p: `/book-lines?accountId=${a}`, need: "view" },
                { m: "GET", p: `/suggestions?accountId=${a}`, need: "view" }, { m: "GET", p: `/summary?accountId=${a}&periodId=${pid}`, need: "view" }, { m: "GET", p: "/reconciliations", need: "view" },
                { m: "POST", p: "/statements", body: { ledgerAccountId: a }, need: "import" }, { m: "DELETE", p: "/statements/nope", need: "import" },
                { m: "POST", p: "/auto-match", body: { ledgerAccountId: a }, need: "match" }, { m: "POST", p: "/matches", body: { ledgerAccountId: a }, need: "match" }, { m: "DELETE", p: "/matches/nope", need: "match" },
                { m: "POST", p: "/bank-lines/nope/entry", body: { counterAccountId: "x" }, need: "post" }, { m: "POST", p: "/book-lines/clear", body: { ledgerAccountId: a }, need: "post" },
                { m: "POST", p: "/reconciliations", body: { ledgerAccountId: a, periodId: pid }, need: "complete" }, { m: "POST", p: "/reconciliations/nope/reopen", body: { reason: "x" }, need: "complete" },
            ];
            const personaFor: Record<string, any> = { view: r.P.viewer, import: r.P.importer, match: r.P.matcher, post: r.P.poster, complete: r.P.completer };
            for (const route of routes) {
                const denied = [r.P.nobody, ...Object.entries(personaFor).filter(([k]) => k !== route.need && !(route.need === "view")).map(([, p]) => p)];
                for (const p of denied) { const res = await r.req(route.m, route.p, p, route.body); assert.equal(res.status, 403, `${p.label} ${route.m} ${route.p} should be refused, got ${res.status}`); }
                const allowed = await r.req(route.m, route.p, personaFor[route.need], route.body);
                assert.notEqual(allowed.status, 403, `${personaFor[route.need].label} ${route.m} ${route.p} must pass the permission gate`); assert.notEqual(allowed.status, 401);
            }
            // requirePermission is documented as "holds this permission (any scope)"; the catalog is what keeps these five at ALL scope for STAFF only, so no OWN grant can be created through role editing
            assert.deepEqual(BANK_RECONCILIATION_PERMISSIONS.map(p => p.key).sort(), [PERM("complete"), PERM("import"), PERM("match"), PERM("post"), PERM("view")]);
            for (const p of BANK_RECONCILIATION_PERMISSIONS) { assert.deepEqual([...p.scopes], ["ALL"]); assert.deepEqual([...p.personas], ["STAFF"]); assert.equal(p.realm, "SCHOOL"); }
            assert.deepEqual(BANK_RECONCILIATION_PERMISSIONS.filter(p => (p as any).isSensitive).map(p => p.key).sort(), [PERM("complete"), PERM("post")]);
        });
    });

    describe("validation and stable error contracts", () => {
        it("bodies are strict: unknown keys, both csv and lines, neither, a zero amount, a bad date, duplicate ids and over-long text are 400 with success:false", async () => {
            const a = await r.newAccount();
            const bad: [string, unknown][] = [
                ["unknown key", { ledgerAccountId: a, csv: "x", surprise: 1 }], ["both csv and lines", { ledgerAccountId: a, csv: "x", lines: [{ date: d(3, 1), description: "x", amountKobo: 1 }] }], ["neither", { ledgerAccountId: a }],
                ["zero amount", { ledgerAccountId: a, lines: [{ date: d(3, 1), description: "x", amountKobo: 0 }] }], ["bad date", { ledgerAccountId: a, lines: [{ date: "03/01/2026", description: "x", amountKobo: 5 }] }],
                ["fractional kobo", { ledgerAccountId: a, lines: [{ date: d(3, 1), description: "x", amountKobo: 1.5 }] }],
            ];
            for (const [what, body] of bad) { const res = await r.req("POST", "/statements", r.P.admin, body); assert.equal(res.status, 400, what); assert.equal(res.body.success, false, what); }
            assert.equal((await r.match(a, ["x", "x"], ["y"])).status, 400, "duplicate ids");
            assert.equal((await r.req("POST", "/book-lines/clear", r.P.admin, { ledgerAccountId: a, journalLineIds: ["x"], reason: "   " })).status, 400, "blank reason");
            assert.equal((await r.req("POST", "/reconciliations/x/reopen", r.P.admin, { reason: "" })).status, 400);
            assert.equal((await r.req("GET", `/bank-lines?accountId=${a}&limit=0`, r.P.admin)).status, 400, "query validation");
            assert.equal((await r.req("GET", `/bank-lines?accountId=${a}&status=weird`, r.P.admin)).status, 400);
            assert.equal((await r.req("GET", "/summary", r.P.admin)).status, 400, "missing query");
        });

        it("domain errors carry stable codes: wrong account type, not found, empty statement, unknown columns, too large, double match, mismatch of totals", async () => {
            const bank = await r.newAccount(), pid = await r.period(3);
            const notBank = await r.req("POST", "/statements", r.P.admin, { ledgerAccountId: r.w.accounts.generalLiability, lines: [{ date: d(3, 1), description: "x", amountKobo: 5 }] });
            assert.deepEqual([notBank.status, r.code(notBank)], [400, "RECONCILIATION_ACCOUNT_INVALID"]);
            const missing = await r.req("POST", "/statements", r.P.admin, { ledgerAccountId: "missing", lines: [{ date: d(3, 1), description: "x", amountKobo: 5 }] }); assert.deepEqual([missing.status, r.code(missing)], [400, "ACCOUNT_NOT_FOUND"]);
            const cols = await r.req("POST", "/statements", r.P.admin, { ledgerAccountId: bank, csv: "just some text\nwith no header" }); assert.deepEqual([cols.status, r.code(cols)], [400, "STATEMENT_COLUMNS_NOT_FOUND"]);
            const empty = await r.req("POST", "/statements", r.P.admin, { ledgerAccountId: bank, csv: "Date,Description,Amount\n" }); assert.deepEqual([empty.status, r.code(empty)], [400, "STATEMENT_EMPTY"]);
            assert.equal((await r.req("DELETE", "/statements/nope", r.P.admin)).status, 404);
            assert.equal((await r.req("DELETE", "/matches/nope", r.P.admin)).status, 404);
            const b1 = await r.book(bank, d(3, 10), 100_000n, "In"), b2 = await r.book(bank, d(3, 11), 50_000n, "In2");
            r.ok(await r.importCsv(bank, [{ date: d(3, 10), desc: "In", amount: "1000.00", bal: "1000.00" }]));
            const [line] = await r.bankLines(bank);
            const diff = await r.match(bank, [line.id], [b1.lineId, b2.lineId]); assert.deepEqual([diff.status, r.code(diff)], [400, "MATCH_TOTALS_DIFFER"]); assert.equal(diff.body.details.differenceKobo, "-50000");
            r.ok(await r.match(bank, [line.id], [b1.lineId]));
            const twice = await r.match(bank, [line.id], [b2.lineId]); assert.deepEqual([twice.status, r.code(twice)], [409, "BANK_LINE_ALREADY_MATCHED"]);
            const current = (await r.sql(`SELECT id FROM "FinancePeriod" WHERE name = $1`, `${r.w.period.year}-${String(r.w.period.month).padStart(2, "0")}`))[0].id;
            const notEnded = await r.complete(bank, current); assert.deepEqual([notEnded.status, r.code(notEnded)], [409, "RECONCILIATION_PERIOD_NOT_ENDED"]);
            assert.ok(pid);
        });
    });

    describe("the whole flow, end to end", () => {
        it("import, list, suggest, auto-match, unmatch, rematch by hand, record a bank charge, clear an opening item, summary, sign off, locked, reopen", async () => {
            const a = await r.newAccount(), pid = await r.period(4);
            const opening = await r.book(a, d(4, 1), 500_000n, "Opening balance");
            const fee = await r.book(a, d(4, 5), 200_000n, "School fees A");
            r.ok(await r.importCsv(a, [
                { date: d(4, 5), desc: "School fees A", amount: "2000.00", bal: "7000.00" },
                { date: d(4, 20), desc: "SMS alert charge", amount: "-50.00", bal: "6950.00" },
            ]));
            const st = r.j(await r.req("GET", `/statements?accountId=${a}`, r.P.admin)); assert.equal(st.length, 1); assert.equal(st[0].lineCount, 2);
            const lines = await r.bankLines(a, "unmatched"); assert.equal(lines.length, 2);
            const bookLines = r.j(r.ok(await r.req("GET", `/book-lines?accountId=${a}&status=unmatched`, r.P.admin))); assert.equal(bookLines.length, 2);
            const sug = r.j(r.ok(await r.req("GET", `/suggestions?accountId=${a}`, r.P.admin))); assert.equal(sug.suggestions.length, 1); assert.equal(sug.suggestions[0].ambiguous, false);
            const auto = r.j(r.ok(await r.req("POST", "/auto-match", r.P.admin, { ledgerAccountId: a }))); assert.equal(auto.matched, 1);
            const matched = await r.bankLines(a, "matched"); assert.equal(matched.length, 1);
            r.ok(await r.req("DELETE", `/matches/${matched[0].matchGroupId}`, r.P.admin)); assert.equal((await r.bankLines(a, "matched")).length, 0);
            const again = r.j(r.ok(await r.match(a, [matched[0].id], [fee.lineId]))); assert.ok(again.id);
            const charge = lines.find((l: any) => l.amountKobo === "-5000" || l.amountKobo === -5000)!;
            const entry = r.j(r.ok(await r.req("POST", `/bank-lines/${charge.id}/entry`, r.P.admin, { counterAccountId: r.w.accounts.generalLiability, description: "SMS charge" }))); assert.ok(entry.journalId);
            const dup = await r.req("POST", `/bank-lines/${charge.id}/entry`, r.P.admin, { counterAccountId: r.w.accounts.generalLiability }); assert.deepEqual([dup.status, r.code(dup)], [409, "BANK_LINE_ALREADY_MATCHED"]);
            const sum1 = r.j(r.ok(await r.summary(a, pid))); assert.equal(sum1.statementBalanceSource, "imported"); assert.equal(sum1.canComplete, false, "the opening item is still outstanding");
            r.ok(await r.req("POST", "/book-lines/clear", r.P.admin, { ledgerAccountId: a, journalLineIds: [opening.lineId], reason: "Money held before the first statement" }));
            const sum2 = r.j(r.ok(await r.summary(a, pid))); assert.equal(sum2.canComplete, true); assert.equal(sum2.differenceKobo, 0);
            const done = r.j(r.ok(await r.complete(a, pid, { note: "April" }))); assert.ok(done.id);
            assert.equal(r.j(r.ok(await r.req("GET", `/reconciliations?accountId=${a}`, r.P.admin))).data.length, 1);
            const locked = await r.match(a, [charge.id], [fee.lineId]); assert.equal(locked.status, 409);
            const lockedUnmatch = await r.req("DELETE", `/matches/${again.id}`, r.P.admin); assert.deepEqual([lockedUnmatch.status, r.code(lockedUnmatch)], [409, "RECONCILIATION_LOCKED"]);
            const dupDone = await r.complete(a, pid); assert.deepEqual([dupDone.status, r.code(dupDone)], [409, "ALREADY_RECONCILED"]);
            const lockedImport = await r.importCsv(a, [{ date: d(4, 25), desc: "Late", amount: "10.00", bal: "6960.00" }]); assert.deepEqual([lockedImport.status, r.code(lockedImport)], [409, "RECONCILIATION_LOCKED"]);
            r.ok(await r.reopen(done.id)); r.ok(await r.complete(a, pid));
        });

        it("duplicate requests: the same file twice is refused as already imported with nothing added; the same sign-off twice answers ALREADY_RECONCILED", async () => {
            const a = await r.newAccount(); const rows = [{ date: d(5, 3), desc: "Fee", amount: "10.00", bal: "10.00" }];
            r.ok(await r.importCsv(a, rows));
            const again = await r.importCsv(a, rows); assert.deepEqual([again.status, r.code(again)], [409, "STATEMENT_ALREADY_IMPORTED"]);
            assert.deepEqual((await r.counts(a)), { statements: 1, lines: 1, groups: 0, journalClaims: 0, reconciliations: 0 });
        });
    });

    describe("tenant isolation", () => {
        it("another school cannot see, import into, match or sign off this school's account, and this school's lists never include the other school's statements", async () => {
            const a = await r.newAccount(), pid = await r.period(6);
            await r.book(a, d(6, 4), 1_000n, "Mine"); r.ok(await r.importCsv(a, [{ date: d(6, 4), desc: "Mine", amount: "10.00", bal: "10.00" }]));
            const other = await r.w.addSchool(); await r.entitle(other.schoolId, true);
            try {
                const hostOf = (path: string, method = "GET", body?: unknown) => r.w.request(method, `/finance/reconciliation${path}`, { token: other.admin.token, host: `${other.subdomain}.localhost`, body });
                assert.equal(r.j(r.ok(await hostOf("/statements"))).length, 0, "the other school has no statements");
                assert.equal(JSON.stringify(r.j(r.ok(await hostOf("/accounts")))).includes(a), false, "the other school's account list does not contain this school's account");
                assert.equal(JSON.stringify(r.j(r.ok(await r.req("GET", "/accounts", r.P.admin)))).includes(a), true);
                const lookup = await hostOf(`/bank-lines?accountId=${a}&status=all`); assert.deepEqual([lookup.status, r.code(lookup)], [400, "ACCOUNT_NOT_FOUND"], "a foreign account id does not exist in the other school");
                const imp = await hostOf("/statements", "POST", { ledgerAccountId: a, lines: [{ date: d(6, 4), description: "x", amountKobo: 5 }] }); assert.deepEqual([imp.status, r.code(imp)], [400, "ACCOUNT_NOT_FOUND"]);
                const sign = await hostOf("/reconciliations", "POST", { ledgerAccountId: a, periodId: pid }); assert.equal(sign.status, 400); assert.equal((await r.reconciliations(a)).length, 0);
                assert.equal((await r.counts(a)).statements, 1, "nothing was written into this school's schema");
                const crossed = await r.w.request("GET", `/finance/reconciliation/bank-lines?accountId=${a}`, { token: other.admin.token, host: `${r.w.subdomain}.localhost` }); assert.deepEqual([crossed.status, r.code(crossed)], [403, "TENANT_MISMATCH"], "a token of one school is not valid on another school's host");
                const crossed2 = await r.w.request("GET", "/finance/reconciliation/statements", { token: r.P.admin.token, host: `${other.subdomain}.localhost` }); assert.deepEqual([crossed2.status, r.code(crossed2)], [403, "TENANT_MISMATCH"]);
            } finally { await other.cleanup(); }
        });
    });

    describe("REM-052: statement balance authority (HTTP)", () => {
        it("an imported running balance wins: a different typed balance is refused (409 STATEMENT_BALANCE_CONFLICT) on the summary and on sign-off, an equal one is harmless, and the audit records the source", async () => {
            const m = await r.readyMonth({ month: 3 });
            const conflict = await r.summary(m.account, m.periodId, "999"); assert.deepEqual([conflict.status, r.code(conflict)], [409, "STATEMENT_BALANCE_CONFLICT"]); assert.equal(conflict.body.details.importedKobo, "100000");
            const refused = await r.complete(m.account, m.periodId, { statementBalanceKobo: 1 }); assert.deepEqual([refused.status, r.code(refused)], [409, "STATEMENT_BALANCE_CONFLICT"]);
            assert.equal((await r.reconciliations(m.account)).length, 0);
            const same = r.j(r.ok(await r.summary(m.account, m.periodId, "100000"))); assert.equal(same.statementBalanceSource, "imported");
            const done = r.j(r.ok(await r.complete(m.account, m.periodId, { statementBalanceKobo: 100000 })));
            const audit = await r.prisma.auditLog.findMany({ where: { action: "finance.bank_reconciliation.completed", entityId: done.id } });
            assert.equal(audit.length, 1); assert.equal((audit[0].newValue as any).balanceSource, "imported");
        });

        it("a typed balance is accepted ONLY when no usable imported balance exists (audited as typed); without one the sign-off asks for it", async () => {
            const a = await r.newAccount(), pid = await r.period(3), b = await r.book(a, d(3, 9), 70_000n, "In");
            r.ok(await r.importCsv(a, [{ date: d(3, 9), desc: "In", amount: "700.00" }], { withBalance: false }));
            const [line] = await r.bankLines(a); r.ok(await r.match(a, [line.id], [b.lineId]));
            const need = r.j(r.ok(await r.summary(a, pid))); assert.equal(need.needsStatementBalance, true); assert.equal(need.statementBalanceSource, null);
            const asked = await r.complete(a, pid); assert.deepEqual([asked.status, r.code(asked)], [400, "STATEMENT_BALANCE_REQUIRED"]);
            const done = r.j(r.ok(await r.complete(a, pid, { statementBalanceKobo: 70000 })));
            const audit = await r.prisma.auditLog.findMany({ where: { action: "finance.bank_reconciliation.completed", entityId: done.id } }); assert.equal((audit[0].newValue as any).balanceSource, "typed");
        });
    });

    describe("REM-054: the statement's stored closing balance is a source", () => {
        it("lines without running balances plus a closing balance given at import: summary and sign-off use that exact stored value, no retyping, and a different typed value is refused", async () => {
            const a = await r.newAccount(), pid = await r.period(3), b = await r.book(a, d(3, 9), 70_000n, "In");
            r.ok(await r.importLines(a, [{ date: d(3, 9), description: "In", amountKobo: 70000 }], { extra: { closingBalanceKobo: 70000 } }));
            const [line] = await r.bankLines(a); r.ok(await r.match(a, [line.id], [b.lineId]));
            const s = r.j(r.ok(await r.summary(a, pid))); assert.deepEqual([s.needsStatementBalance, s.statementBalanceSource, s.statementBalanceKobo, s.canComplete], [false, "statement_closing", 70000, true]);
            const conflict = await r.summary(a, pid, "69999"); assert.deepEqual([conflict.status, r.code(conflict)], [409, "STATEMENT_BALANCE_CONFLICT"]);
            const done = r.j(r.ok(await r.complete(a, pid)));
            const audit = await r.prisma.auditLog.findMany({ where: { action: "finance.bank_reconciliation.completed", entityId: done.id } }); assert.equal((audit[0].newValue as any).balanceSource, "statement_closing");
        });

        it("deterministic rules: a later statement without a closing balance makes the earlier header not applicable (typed value needed again); the latest statement's header wins when two end on the same day", async () => {
            const a = await r.newAccount(), pid = await r.period(3);
            r.ok(await r.importLines(a, [{ date: d(3, 9), description: "First", amountKobo: 1000 }], { extra: { closingBalanceKobo: 1000 } }));
            assert.equal(r.j(r.ok(await r.summary(a, pid))).statementBalanceSource, "statement_closing");
            r.ok(await r.importLines(a, [{ date: d(3, 20), description: "Second", amountKobo: 500 }]));      // no closing balance, later in the month
            const after = r.j(r.ok(await r.summary(a, pid))); assert.deepEqual([after.needsStatementBalance, after.statementBalanceSource], [true, null]);
            const b = await r.newAccount();
            r.ok(await r.importLines(b, [{ date: d(3, 9), description: "A", amountKobo: 1000 }], { extra: { closingBalanceKobo: 1000 } }));
            r.ok(await r.importLines(b, [{ date: d(3, 9), description: "B", amountKobo: 1000 }], { extra: { closingBalanceKobo: 2000 } }));
            assert.equal(r.j(r.ok(await r.summary(b, pid))).statementBalanceKobo, 2000, "most recently imported statement wins a tie");
            const c = await r.newAccount();                         // a statement that ends after the month is never the month's balance
            r.ok(await r.importLines(c, [{ date: d(4, 9), description: "April", amountKobo: 1000 }], { extra: { closingBalanceKobo: 1000 } }));
            assert.equal(r.j(r.ok(await r.summary(c, pid))).needsStatementBalance, true);
        });
    });

    describe("REM-054 (review correction): the LATEST applicable statement decides, never an older header", () => {
        const stmt = async (a: string) => (await r.sql(`SELECT to_char("startDate", 'YYYY-MM-DD') AS s, to_char("endDate", 'YYYY-MM-DD') AS e, "lineCount" AS n FROM "BankStatement" WHERE "ledgerAccountId" = $1 ORDER BY "importedAt" DESC, id DESC`, a)) as { s: string; e: string; n: number }[];

        it("two statements end on the same day and the later-imported one has NO closing balance: the older header is not used, the summary needs a typed balance, and the sign-off asks for it", async () => {
            const a = await r.newAccount(), pid = await r.period(3), b = await r.book(a, d(3, 9), 70_000n, "In");
            r.ok(await r.importLines(a, [{ date: d(3, 9), description: "In", amountKobo: 70000 }], { extra: { closingBalanceKobo: 70000 } }));
            assert.equal(r.j(r.ok(await r.summary(a, pid))).statementBalanceSource, "statement_closing", "before the newer upload the header is the evidence");
            r.ok(await r.importLines(a, [{ date: d(3, 9), description: "Second same-day row", amountKobo: 500 }]));        // same end date, imported later, no closing balance
            const s = r.j(r.ok(await r.summary(a, pid))); assert.deepEqual([s.needsStatementBalance, s.statementBalanceSource, s.statementBalanceKobo], [true, null, null]);
            const [line] = (await r.bankLines(a)).filter((l: any) => l.description === "In"); r.ok(await r.match(a, [line.id], [b.lineId]));
            const second = (await r.bankLines(a, "unmatched"))[0]; r.ok(await r.req("POST", `/bank-lines/${second.id}/entry`, r.P.admin, { counterAccountId: r.w.accounts.generalLiability, description: "Second row" }));
            const asked = await r.complete(a, pid); assert.deepEqual([asked.status, r.code(asked)], [400, "STATEMENT_BALANCE_REQUIRED"], "the stale 70000 header must not be used");
            assert.equal((await r.reconciliations(a)).length, 0);
            const done = r.j(r.ok(await r.complete(a, pid, { statementBalanceKobo: 70500 })));
            const audit = await r.prisma.auditLog.findMany({ where: { action: "finance.bank_reconciliation.completed", entityId: done.id } }); assert.equal((audit[0].newValue as any).balanceSource, "typed");
        });

        it("a later same-day statement that DOES carry a closing balance still wins (the documented tie rule), and an earlier-imported header-less one never overrides a later header", async () => {
            const a = await r.newAccount(), pid = await r.period(3);
            r.ok(await r.importLines(a, [{ date: d(3, 9), description: "A", amountKobo: 1000 }]));                                                   // no closing
            r.ok(await r.importLines(a, [{ date: d(3, 9), description: "B", amountKobo: 1000 }], { extra: { closingBalanceKobo: 2000 } }));           // later, with closing
            const s = r.j(r.ok(await r.summary(a, pid))); assert.deepEqual([s.statementBalanceSource, s.statementBalanceKobo], ["statement_closing", 2000]);
        });

        it("an overlapping newer upload whose last rows are already stored: its period ends where its LAST ROW is (rows already present count), so the older header is not authoritative and a typed balance is required", async () => {
            const a = await r.newAccount(), pid = await r.period(3);
            r.ok(await r.importLines(a, [{ date: d(3, 5), description: "Early", amountKobo: 1000 }, { date: d(3, 28), description: "Late", amountKobo: 2000 }], { extra: { closingBalanceKobo: 3000 } }));
            assert.equal(r.j(r.ok(await r.summary(a, pid))).statementBalanceSource, "statement_closing");
            // a re-export (no closing balance) that repeats both rows and adds one the first file lacked
            const re = r.j(r.ok(await r.importLines(a, [{ date: d(3, 5), description: "Early", amountKobo: 1000 }, { date: d(3, 15), description: "Backfilled", amountKobo: 500 }, { date: d(3, 28), description: "Late", amountKobo: 2000 }])));
            assert.deepEqual([re.imported, re.skippedDuplicates], [1, 2]);
            const [latest] = await stmt(a); assert.deepEqual([latest.e, latest.n], [d(3, 28), 1], "end date follows the file (its last row, already stored), line count is only what was new");
            const s = r.j(r.ok(await r.summary(a, pid))); assert.deepEqual([s.needsStatementBalance, s.statementBalanceSource], [true, null]);
        });

        it("control: an overlapping newer upload that stops EARLIER than the header's statement leaves that header authoritative (it is still the latest word at the month end)", async () => {
            const a = await r.newAccount(), pid = await r.period(3);
            r.ok(await r.importLines(a, [{ date: d(3, 5), description: "Early", amountKobo: 1000 }, { date: d(3, 28), description: "Late", amountKobo: 2000 }], { extra: { closingBalanceKobo: 3000 } }));
            r.ok(await r.importLines(a, [{ date: d(3, 5), description: "Early", amountKobo: 1000 }, { date: d(3, 10), description: "Mid", amountKobo: 700 }]));
            const s = r.j(r.ok(await r.summary(a, pid))); assert.deepEqual([s.statementBalanceSource, s.statementBalanceKobo], ["statement_closing", 3000]);
        });
    });

    describe("REM-055: malformed transactions are never silently discarded", () => {
        it("a transaction with an unreadable date and 'balance'/'total' in its narration is reported (422, with its row) unless the person confirms; genuine summary rows are still ignored", async () => {
            const a = await r.newAccount();
            const text = "Date,Description,Reference,Amount,Balance\n,Opening Balance,,,0.00\n2026-03-05,Salary,,1000.00,1000.00\n31-31-2026,Balance transfer to savings,,-2500.00,\n,Total,,1000.00,\n,Closing Balance,,,1000.00\n";
            const refused = await r.req("POST", "/statements", r.P.admin, { ledgerAccountId: a, csv: text });
            assert.deepEqual([refused.status, r.code(refused)], [422, "STATEMENT_ROWS_UNREADABLE"]); assert.deepEqual(refused.body.details.problems.map((p: any) => p.row), [4]);
            assert.equal((await r.counts(a)).statements, 0, "nothing was imported");
            const skipped = r.j(r.ok(await r.req("POST", "/statements", r.P.admin, { ledgerAccountId: a, csv: text, skipUnreadableRows: true })));
            assert.equal(skipped.imported, 1); assert.equal(skipped.unreadableRowCount, 1); assert.equal(skipped.unreadableRows[0].row, 4);
        });
    });

    describe("REM-056: identical transactions and overlapping statements", () => {
        const fee = (date: string, ref?: string) => ({ date, desc: "POS fee", amount: "-50.00", ref });
        it("two identical transactions in ONE file are both imported (neither is a duplicate of the other)", async () => {
            const a = await r.newAccount(); const res = r.j(r.ok(await r.importCsv(a, [fee(d(3, 5)), fee(d(3, 5))], { withBalance: false })));
            assert.deepEqual([res.imported, res.skippedDuplicates], [2, 0]); assert.equal((await r.bankLines(a)).length, 2);
        });
        it("a later overlapping file with only ONE of two identical stored transactions is AMBIGUOUS: refused with the groups listed and nothing written; confirming trusts the stored ones", async () => {
            const a = await r.newAccount();
            r.ok(await r.importCsv(a, [fee(d(3, 5)), fee(d(3, 5)), { date: d(3, 6), desc: "Other", amount: "5.00" }], { withBalance: false }));
            const overlap = [fee(d(3, 5)), { date: d(3, 7), desc: "New", amount: "7.00" }];
            const refused = await r.importCsv(a, overlap, { withBalance: false });
            assert.deepEqual([refused.status, r.code(refused)], [409, "STATEMENT_DUPLICATES_AMBIGUOUS"]);
            assert.deepEqual(refused.body.details.groups, [{ date: d(3, 5), amountKobo: "-5000", reference: null, description: "POS fee", inFile: 1, alreadyStored: 2 }]);
            assert.deepEqual(await r.counts(a), { statements: 1, lines: 3, groups: 0, journalClaims: 0, reconciliations: 0 });
            const confirmed = r.j(r.ok(await r.importCsv(a, overlap, { withBalance: false, extra: { confirmAmbiguousDuplicates: true } })));
            assert.deepEqual([confirmed.imported, confirmed.skippedDuplicates], [1, 1]); assert.equal((await r.bankLines(a)).length, 4);
        });
        it("a later file with MORE copies than stored is also ambiguous; an identical re-upload of an overlap that agrees on counts is silent", async () => {
            const a = await r.newAccount(); r.ok(await r.importCsv(a, [fee(d(3, 5))], { withBalance: false }));
            const more = await r.importCsv(a, [fee(d(3, 5)), fee(d(3, 5))], { withBalance: false }); assert.deepEqual([more.status, r.code(more)], [409, "STATEMENT_DUPLICATES_AMBIGUOUS"]);
            const agree = r.j(r.ok(await r.importCsv(a, [fee(d(3, 5)), { date: d(3, 8), desc: "New", amount: "1.00" }], { withBalance: false }))); assert.deepEqual([agree.imported, agree.skippedDuplicates], [1, 1]);
        });
        describe("counts, not positions: deleting a statement leaves gaps in the stored occurrence numbers", () => {
            const X = { date: d(3, 5), amountKobo: -5000n, reference: null as string | null, description: "POS fee" };
            const storedKeys = async (a: string) => (await r.sql(`SELECT "dedupeKey" AS k FROM "BankStatementLine" WHERE "ledgerAccountId" = $1`, a)).map((x: any) => x.k as string).sort();
            const keys = (...n: number[]) => n.map(i => dedupeKeyFor(X, i)).sort();
            const upload = (a: string, copies: number, confirm = false) => r.importCsv(a, Array.from({ length: copies }, () => fee(d(3, 5))), { withBalance: false, extra: confirm ? { confirmAmbiguousDuplicates: true } : {} });

            it("the review's sequence: one X stored, two X confirmed (surplus stored as X#2), the first statement deleted while unmatched, then a one-row statement: it is a repeat and the stored count stays ONE", async () => {
                const a = await r.newAccount();
                const s1 = r.j(r.ok(await upload(a, 1)));                                                         // X#1
                assert.deepEqual(await storedKeys(a), keys(1));
                const refused = await upload(a, 2); assert.deepEqual([refused.status, r.code(refused)], [409, "STATEMENT_DUPLICATES_AMBIGUOUS"]);
                const s2 = r.j(r.ok(await upload(a, 2, true))); assert.deepEqual([s2.imported, s2.skippedDuplicates], [1, 1]);   // only the surplus, as X#2
                assert.deepEqual(await storedKeys(a), keys(1, 2));
                r.ok(await r.req("DELETE", `/statements/${s1.statement.id}`, r.P.admin));                      // unmatched: allowed; removes X#1
                assert.deepEqual(await storedKeys(a), keys(2), "the remaining transaction carries only X#2: a gap at 1");
                const again = await upload(a, 1);                                                                 // one X row: equal to the stored count (1)
                assert.deepEqual([again.status, r.code(again)], [409, "STATEMENT_ALREADY_IMPORTED"], again.raw.slice(0, 200));
                assert.deepEqual(await r.counts(a), { statements: 1, lines: 1, groups: 0, journalClaims: 0, reconciliations: 0 }, "still exactly one stored transaction");
                assert.deepEqual(await storedKeys(a), keys(2));
            });

            it("confirmed surplus with a gap: only the surplus is imported, under occurrence numbers that do not collide (stored X#3 alone, a two-row file: ONE new row, as X#1)", async () => {
                const a = await r.newAccount();
                const s1 = r.j(r.ok(await upload(a, 1))), s2 = r.j(r.ok(await upload(a, 2, true))); r.ok(await upload(a, 3, true));      // X#1, then X#2, then X#3
                assert.deepEqual(await storedKeys(a), keys(1, 2, 3));
                r.ok(await r.req("DELETE", `/statements/${s1.statement.id}`, r.P.admin)); r.ok(await r.req("DELETE", `/statements/${s2.statement.id}`, r.P.admin));
                assert.deepEqual(await storedKeys(a), keys(3), "only X#3 remains");
                const refused = await upload(a, 2); assert.deepEqual([refused.status, r.code(refused)], [409, "STATEMENT_DUPLICATES_AMBIGUOUS"]);
                assert.deepEqual(refused.body.details.groups.map((g: any) => [g.inFile, g.alreadyStored]), [[2, 1]]);
                const ok = r.j(r.ok(await upload(a, 2, true))); assert.deepEqual([ok.imported, ok.skippedDuplicates], [1, 1], "exactly the surplus");
                assert.deepEqual(await storedKeys(a), keys(1, 3), "the new row took the free number 1, nothing collided");
                assert.equal((await r.bankLines(a)).length, 2);
                const same = await upload(a, 2); assert.deepEqual([same.status, r.code(same)], [409, "STATEMENT_ALREADY_IMPORTED"], "now the stored count equals the file's: a plain repeat");
            });
        });

        it("transactions that carry distinct bank references are never confused, even if everything else is identical", async () => {
            const a = await r.newAccount(); r.ok(await r.importCsv(a, [fee(d(3, 5), "TX-1")], { withBalance: false }));
            const later = r.j(r.ok(await r.importCsv(a, [fee(d(3, 5), "TX-2")], { withBalance: false }))); assert.deepEqual([later.imported, later.skippedDuplicates], [1, 0]);
        });
    });

    describe("REM-057: automatic matching never applies a misleading pair", () => {
        it("adversarial graph: the strongest pair would take the only candidate of another line; both pairs are suggested as the best global assignment, flagged for review, and auto-match applies NOTHING", async () => {
            const a = await r.newAccount();
            const k1 = await r.book(a, d(3, 5), 10_000n, "kone"), k2 = await r.book(a, d(3, 3), 10_000n, "ktwo");
            r.ok(await r.importCsv(a, [{ date: d(3, 5), desc: "p1", amount: "100.00" }, { date: d(3, 8), desc: "p2", amount: "100.00" }], { withBalance: false }));
            const sug = r.j(r.ok(await r.req("GET", `/suggestions?accountId=${a}`, r.P.admin))).suggestions;
            assert.equal(sug.length, 2, "both bank lines get a partner: the better global assignment"); assert.ok(sug.every((s: any) => s.ambiguous === true));
            const auto = r.j(r.ok(await r.req("POST", "/auto-match", r.P.admin, { ledgerAccountId: a })));
            assert.deepEqual([auto.matched, auto.ambiguousLeftForReview], [0, 2]); assert.equal((await r.counts(a)).groups, 0);
            assert.ok(k1 && k2);
        });
        it("control: an unambiguous pair is still applied automatically", async () => {
            const a = await r.newAccount(); const k = await r.book(a, d(3, 5), 25_000n, "Fees"); r.ok(await r.importCsv(a, [{ date: d(3, 5), desc: "Fees", amount: "250.00" }], { withBalance: false }));
            const auto = r.j(r.ok(await r.req("POST", "/auto-match", r.P.admin, { ledgerAccountId: a }))); assert.deepEqual([auto.matched, auto.ambiguousLeftForReview], [1, 0]); assert.ok(k);
        });
    });
});
