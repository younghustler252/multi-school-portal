import type { UnreadableReason } from "./tenant-aggregation.types";

/*
| Maps what the database layer throws to ONE reason of the closed vocabulary. Pure: it looks at codes and shapes,
| never at the text of a school's data. The raw error is kept by the caller for the server log only.
|
| Shapes seen (Prisma 7 client engine + @prisma/adapter-pg, see docs/backend/evidence and the DB tests):
|   - TenantPoolCapacityError            { code: "TENANT_POOL_CAPACITY" }                 -> pool_capacity
|   - Prisma P2028 "Unable to start a transaction in the given time"                       -> pool_capacity
|   - Prisma P2028 expired transaction / P1008 socket timeout                             -> timeout
|   - SQLSTATE 57014 query_canceled (statement_timeout), as `cause.code` of a driver-adapter error, or `meta.driverAdapterError.cause.code`, or `code` -> timeout
|   - Prisma P2021 / P2022, SQLSTATE 42P01 / 42703 (missing relation / column)             -> schema_error
|   - Prisma P1001 / P1002 / P1017 / P2037, SQLSTATE 08xxx / 53300 / 57P01-57P03, TenantPoolShuttingDown -> connection_error
| Anything else is `unknown`.
*/
type Loose = { code?: unknown; message?: unknown; cause?: unknown; meta?: unknown };

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** Every code-like string found on the error and on the causes the driver layers wrap around it (bounded depth). */
function collectCodes(error: unknown): { codes: string[]; kinds: string[]; messages: string[] } {
    const codes: string[] = [], kinds: string[] = [], messages: string[] = [];
    const seen = new Set<unknown>();
    const visit = (node: unknown, depth: number) => {
        if (!node || typeof node !== "object" || seen.has(node) || depth > 4) return;
        seen.add(node);
        const n = node as Loose & { kind?: unknown; originalCode?: unknown; driverAdapterError?: unknown };
        for (const c of [n.code, n.originalCode]) { const s = str(c); if (s) codes.push(s); }
        const k = str(n.kind); if (k) kinds.push(k);
        const m = str(n.message); if (m) messages.push(m);
        visit(n.cause, depth + 1);
        visit(n.driverAdapterError, depth + 1);
        if (n.meta && typeof n.meta === "object") visit((n.meta as Loose & { driverAdapterError?: unknown }).driverAdapterError, depth + 1);
    };
    visit(error, 0);
    return { codes, kinds, messages };
}

export function classifyTenantError(error: unknown): UnreadableReason {
    const { codes, kinds, messages } = collectCodes(error);
    const has = (...wanted: string[]) => codes.some(c => wanted.includes(c));
    const text = messages.join(" | ").toLowerCase();

    if (has("TENANT_POOL_CAPACITY")) return "pool_capacity";
    if (has("P2028") && /unable to start a transaction/.test(text)) return "pool_capacity";

    if (has("57014", "P1008") || kinds.includes("SocketTimeout")) return "timeout";
    if (has("P2028") && /(expired transaction|timeout for this transaction|transaction already closed)/.test(text)) return "timeout";
    if (/canceling statement due to statement timeout/.test(text)) return "timeout";

    if (has("P2021", "P2022", "42P01", "42703") || kinds.includes("TableDoesNotExist") || kinds.includes("ColumnNotFound")) return "schema_error";

    if (has("P1001", "P1002", "P1017", "P2037", "TENANT_POOL_SHUTTING_DOWN", "53300", "57P01", "57P02", "57P03")
        || codes.some(c => /^08/.test(c))
        || kinds.some(k => ["DatabaseNotReachable", "ConnectionClosed", "TooManyConnections", "TlsConnectionError", "AuthenticationFailed"].includes(k))) return "connection_error";

    return "unknown";
}
