/* The fail-closed guard for anything that creates or drops schemas (scripts/lib/disposable-database.ts). Pure: no connection is ever opened. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { APPROVED_HOSTS, APPROVED_TARGETS, assertDisposableTarget, assertSameDisposableTarget, parseDisposableTarget, UnsafeDatabaseTargetError } from "../../scripts/lib/disposable-database";

const refused = (url: unknown, opts?: Parameters<typeof assertDisposableTarget>[1]) =>
    assert.throws(() => assertDisposableTarget(url, opts), (e: unknown) => e instanceof UnsafeDatabaseTargetError && (e as UnsafeDatabaseTargetError).code === "UNSAFE_DATABASE_TARGET", String(url));
const CI = "postgresql://schoolos_ci:schoolos_ci@localhost:5432/schoolos_test";

describe("disposable database guard: what is accepted", () => {
    for (const [name, url, expected] of [
        ["the CI service identity", CI, { host: "localhost", port: 5432, database: "schoolos_test" }],
        ["the documented local name", "postgresql://postgres:password@localhost:5432/core_test", { host: "localhost", port: 5432, database: "core_test" }],
        ["IPv4 loopback", "postgres://u:p@127.0.0.1:5432/schoolos_test", { host: "127.0.0.1", port: 5432, database: "schoolos_test" }],
        ["IPv6 loopback", "postgresql://u:p@[::1]:5432/core_test", { host: "::1", port: 5432, database: "core_test" }],
        ["default port and an approved parameter", "postgresql://u:p@LOCALHOST/schoolos_test?sslmode=disable", { host: "localhost", port: 5432, database: "schoolos_test" }],
    ] as const) it(name, () => assert.deepEqual(parseDisposableTarget(url), expected));

    it("the allowlist is exactly the explicit loopback x 5432 x {schoolos_test, core_test} tuples (6), nothing computed from a pattern", () => {
        assert.equal(APPROVED_TARGETS.length, 6);
        assert.deepEqual([...new Set(APPROVED_TARGETS.map(t => t.port))], [5432]);
        assert.deepEqual([...new Set(APPROVED_TARGETS.map(t => t.database))].sort(), ["core_test", "schoolos_test"]);
    });
    it("the host allowlist is loopback only", () => assert.deepEqual([...APPROVED_HOSTS], ["localhost", "127.0.0.1", "::1"]));
});

describe("disposable database guard: exact identity (item 1): a valid-looking but unapproved port or database name is refused", () => {
    for (const port of [5433, 5544, 5431, 1, 6543, 65535, 15432, 54320])
        it(`refuses approved host and database on unapproved port ${port}`, () => refused(`postgresql://u:p@localhost:${port}/schoolos_test`));
    for (const name of ["schoolos_test_prod", "core_test_live", "schoolos_test_ab12", "core_test_x1", "schoolos_test_1", "core_test_staging", "schoolos_test_prod_copy"])
        it(`refuses suffixed database ${name} even on an approved host and port`, () => refused(`postgresql://u:p@localhost:5432/${name}`));
    it("refuses the combination on each approved host when the port is not 5432", () => { for (const host of ["localhost", "127.0.0.1", "[::1]"]) refused(`postgresql://u:p@${host}:5433/core_test`); });
    it("refuses non-integer or out-of-range ports", () => { for (const port of ["0", "65536", "99999", "5432x"]) refused(`postgresql://u:p@localhost:${port}/schoolos_test`); });
    it("the confirmation does not widen it: --confirm-database with a suffixed name is still refused", () =>
        refused("postgresql://u:p@localhost:5432/schoolos_test_prod", { confirmDatabase: "schoolos_test_prod", requireConfirm: true }));
    it("two different approved tuples are different targets", () =>
        assert.throws(() => assertSameDisposableTarget("postgresql://u:p@localhost:5432/schoolos_test", "postgresql://u:p@localhost:5432/core_test"), UnsafeDatabaseTargetError));
});

describe("disposable database guard: ambiguous database names are refused", () => {
    for (const name of ["contest", "production_test", "prod_test", "test", "testing", "mytest", "staging_test", "schoolos", "schoolos_prod", "postgres", "SCHOOLOS_TEST", "core_testing",
        "schoolos_test_", "schoolos_test_TOOLONGSUFFIX123", "schoolos_test-1", "core_test.old", ""])
        it(`refuses database "${name}" on an approved host`, () => refused(`postgresql://u:p@localhost:5432/${name}`));

    for (const name of ["schoolos%5Ftest", "schoolos_test%00", "schoolos_test/extra", "schoolos_test;DROP", "..%2Fschoolos_test"])
        it(`refuses a malformed or encoded name ${JSON.stringify(name)}`, () => refused(`postgresql://u:p@localhost:5432/${name}`));
});

describe("disposable database guard: unapproved and remote targets are refused", () => {
    for (const host of ["db.example.com", "10.0.0.5", "192.168.1.20", "172.17.0.2", "0.0.0.0", "localhost.evil.com", "127.0.0.1.nip.io", "evil-localhost", "db.supabase.co",
        "pooler.supabase.com", "prod-db.internal", "[2001:db8::1]", "loc%61lhost", "localhost,db.example.com", "localhost.", "postgres"])
        it(`refuses host ${host} even with an approved database name`, () => refused(`postgresql://u:p@${host}:5432/schoolos_test`));

    it("refuses a URL with no host (default or unix-socket connection)", () => { refused("postgresql:///schoolos_test"); refused("postgresql://u:p@/schoolos_test"); refused("postgresql://%2Fvar%2Frun%2Fpostgresql/schoolos_test"); });

    for (const q of ["host=db.example.com", "hostaddr=10.0.0.5", "service=prod", "options=-csearch_path%3Dpublic", "dbname=production", "port=6543", "user=admin", "sslmode=require&host=db.example.com", "target_session_attrs=read-write"])
        it(`refuses a connection override in the query string: ${q}`, () => refused(`${CI}?${q}`));

    it("refuses a fragment, other protocols, whitespace and non-strings", () => {
        refused(`${CI}#frag`); refused("mysql://u:p@localhost:3306/schoolos_test"); refused("http://localhost:5432/schoolos_test"); refused("localhost:5432/schoolos_test");
        refused(` ${CI}`); refused(`${CI} `); refused(`${CI}\n`); refused("postgresql://u:p@local host/schoolos_test");
        for (const v of [undefined, null, "", 0, {}, ["a"]]) refused(v);
    });

    it("refuses an invalid port", () => { refused("postgresql://u:p@localhost:0/schoolos_test"); refused("postgresql://u:p@localhost:99999/schoolos_test"); refused("postgresql://u:p@localhost:abc/schoolos_test"); });

    it("never echoes the URL or its password in the error", () => {
        try { assertDisposableTarget("postgresql://admin:SuperSecret123@db.example.com:5432/production_test"); assert.fail("should refuse"); }
        catch (e) { assert.doesNotMatch(String((e as Error).message), /SuperSecret123|admin|db\.example\.com|production_test/); }
    });
});

describe("disposable database guard: explicit confirmation and same-target check", () => {
    it("when confirmation is required it must equal the database name exactly", () => {
        assert.doesNotThrow(() => assertDisposableTarget(CI, { requireConfirm: true, confirmDatabase: "schoolos_test" }));
        for (const c of [undefined, "", "schoolos", "SCHOOLOS_TEST", "schoolos_test ", "core_test", "test"]) refused(CI, { requireConfirm: true, confirmDatabase: c });
    });

    it("the harness URL and the application's DATABASE_URL must be the same approved target", () => {
        assert.doesNotThrow(() => assertSameDisposableTarget(CI, CI));
        refused(undefined); // no DATABASE_URL at all
        assert.throws(() => assertSameDisposableTarget(CI, "postgresql://u:p@localhost:5432/core_test"), UnsafeDatabaseTargetError);
        assert.throws(() => assertSameDisposableTarget(CI, "postgresql://u:p@localhost:5433/schoolos_test"), UnsafeDatabaseTargetError);
        assert.throws(() => assertSameDisposableTarget(CI, "postgresql://u:p@db.example.com:5432/schoolos_test"), UnsafeDatabaseTargetError);
        assert.throws(() => assertSameDisposableTarget(CI, "postgresql://nobody:nobody@127.0.0.1:1/none"), UnsafeDatabaseTargetError, "the setup's dead-address fallback is not an approved target");
    });
});
