// Fakes for the S6.2 readers: a tiny in-memory "tenant" that understands exactly the statements the readers are allowed to issue.
import type { TenantReadSession } from "../../src/modules/analytics/tenant-aggregation/tenant-aggregation.types";

export interface FakeTenant {
    students: Array<Record<string, unknown>>;
    staff: Array<Record<string, unknown>>;
    memberships: Array<Record<string, unknown>>;
    payments: Array<Record<string, unknown>>;
}
export const emptyTenant = (): FakeTenant => ({ students: [], staff: [], memberships: [], payments: [] });

const matches = (row: Record<string, unknown>, where: Record<string, unknown> = {}) =>
    Object.entries(where).every(([k, v]) => (v === null ? row[k] == null : row[k] === v));

export interface Call { model: string; method: string; args: unknown }

/** `overrides` lets a test make a statement return something the real database could not (to probe the guards) or fail. */
export function fakeSession(t: FakeTenant, opts: { calls?: Call[]; override?: (c: Call) => unknown | undefined; fail?: (c: Call) => Error | undefined } = {}): TenantReadSession {
    const calls = opts.calls ?? [];
    const wrap = (model: string, rows: Array<Record<string, unknown>>) => new Proxy({}, {
        get: (_t, method: string) => (args: any) => {
            const call = { model, method, args };
            calls.push(call);
            const err = opts.fail?.(call); if (err) return Promise.reject(err);
            const forced = opts.override?.(call); if (forced !== undefined) return Promise.resolve(forced);
            if (method === "count") return Promise.resolve(rows.filter(r => matches(r, args?.where)).length);
            if (method === "groupBy") {
                const by: string = args.by[0];
                const groups = new Map<unknown, number>();
                for (const r of rows.filter(r => matches(r, args?.where))) groups.set(r[by], (groups.get(r[by]) ?? 0) + 1);
                return Promise.resolve([...groups].map(([k, n]) => ({ [by]: k, _count: { _all: n } })));
            }
            return Promise.reject(new Error(`the fake tenant does not allow ${model}.${method}`));   // any other statement is a test failure
        },
    });
    const db = { student: wrap("student", t.students), staff: wrap("staff", t.staff), membership: wrap("membership", t.memberships), payment: wrap("payment", t.payments) };
    return { run: <T,>(statement: (d: any) => Promise<T>) => statement(db) } as TenantReadSession;
}
