/*
|--------------------------------------------------------------------------
| DISPOSABLE DATABASE GUARD (fail closed)
|
| Anything that creates schemas, runs tenant migrations or drops schemas (the test helper, the S2 evidence harness) must call
| this BEFORE opening any connection. A database name that merely contains "test" is NOT proof of anything: `contest` and
| `production_test` contain it. A target is accepted only when ALL of these hold:
|
|   1. protocol is postgres:// or postgresql://, one plain host, no unix socket, no host list;
|   2. the host is one of APPROVED_HOSTS (loopback only; this is also the CI service identity, localhost:5432);
|   3. the database name matches APPROVED_DATABASE_NAME exactly (schoolos_test, core_test, or either with a short suffix);
|   4. the URL carries no connection-string override of host, hostaddr, service, options, ... (only APPROVED_QUERY_PARAMS);
|   5. callers that DROP or create many schemas also pass `confirmDatabase`, which must equal the database name.
|
| No environment variable widens the allowlist. Nothing here reads the network or the database.
|--------------------------------------------------------------------------
*/
export const APPROVED_HOSTS: readonly string[] = ["localhost", "127.0.0.1", "::1"];
export const APPROVED_DATABASE_NAME = /^(schoolos|core)_test(_[a-z0-9]{1,12})?$/;
export const APPROVED_QUERY_PARAMS: readonly string[] = ["sslmode", "connect_timeout", "application_name"];

export class UnsafeDatabaseTargetError extends Error {
    readonly code = "UNSAFE_DATABASE_TARGET";
    constructor(reason: string) { super(`Refusing to use this database: ${reason}. Only an approved disposable test database on this machine is allowed.`); this.name = "UnsafeDatabaseTargetError"; }
}

export interface DatabaseTarget { host: string; port: number; database: string }
export const targetKey = (t: DatabaseTarget) => `${t.host}:${t.port}/${t.database}`;

/** Parses and validates. Never echoes the URL (it may hold a password): messages name the rule that failed, not the value. */
export function parseDisposableTarget(url: unknown): DatabaseTarget {
    if (typeof url !== "string" || url.length === 0) throw new UnsafeDatabaseTargetError("no database URL was given");
    if (url !== url.trim() || /[\u0000-\u001f\u007f\s]/.test(url)) throw new UnsafeDatabaseTargetError("the URL contains whitespace or control characters");

    let u: URL;
    try { u = new URL(url); } catch { throw new UnsafeDatabaseTargetError("the URL cannot be parsed"); }
    if (u.protocol !== "postgresql:" && u.protocol !== "postgres:") throw new UnsafeDatabaseTargetError("the URL is not a postgres:// or postgresql:// URL");
    if (u.hash) throw new UnsafeDatabaseTargetError("the URL has a fragment");

    const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (!host) throw new UnsafeDatabaseTargetError("the URL has no host (a default or unix-socket connection is not allowed)");
    if (!APPROVED_HOSTS.includes(host)) throw new UnsafeDatabaseTargetError("the host is not an approved local test host (localhost, 127.0.0.1, ::1)");

    for (const key of u.searchParams.keys()) {
        if (!APPROVED_QUERY_PARAMS.includes(key)) throw new UnsafeDatabaseTargetError(`the URL carries a connection override (\`${key.slice(0, 20)}\`) that could change the real target`);
    }

    const port = u.port === "" ? 5432 : Number(u.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new UnsafeDatabaseTargetError("the port is invalid");

    const rawName = u.pathname.replace(/^\//, "");
    if (rawName.includes("/") || rawName.includes("%")) throw new UnsafeDatabaseTargetError("the database name is not a single plain name");
    if (!APPROVED_DATABASE_NAME.test(rawName)) throw new UnsafeDatabaseTargetError("the database name is not on the approved disposable-test list (schoolos_test, core_test, optionally with a short suffix); a name containing \"test\" is not enough");

    return { host, port, database: rawName };
}

/** Throws unless `url` is an approved disposable target. `confirmDatabase`, when required by the caller, must equal the database name exactly. */
export function assertDisposableTarget(url: unknown, opts: { confirmDatabase?: string; requireConfirm?: boolean } = {}): DatabaseTarget {
    const target = parseDisposableTarget(url);
    if (opts.requireConfirm && opts.confirmDatabase !== target.database)
        throw new UnsafeDatabaseTargetError("explicit confirmation is missing or does not match the database name (pass --confirm-database <name>)");
    return target;
}

/** Two URLs must be the SAME approved target (for example the harness URL and the app's DATABASE_URL). */
export function assertSameDisposableTarget(a: unknown, b: unknown): DatabaseTarget {
    const ta = parseDisposableTarget(a), tb = parseDisposableTarget(b);
    if (targetKey(ta) !== targetKey(tb)) throw new UnsafeDatabaseTargetError("the harness database and the application's DATABASE_URL are different targets");
    return ta;
}
