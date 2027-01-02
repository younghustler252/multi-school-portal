import type { TenantAcceptanceResult } from "./invite-tenant-acceptance.service";

/*
| P3 -> P4 provenance (R4.1.2C). P4 must run only on the result of the immediately preceding P3 call (a fresh commit, or the verified
| `alreadyCommitted` result of a retry), never on a handle that has only been through P2. P3 stamps each result it returns by registering it here;
| P4 accepts only objects that were stamped. The registry is a WeakSet of frozen objects: it cannot be forged by building a lookalike literal or
| by mutating a returned one, it holds no strong reference (no leak), and it carries no data off the process (a receipt is never serialised).
| It proves provenance inside one process only; the deterministic membership id and the persisted invite are still re-checked by P4.
*/
const issued = new WeakSet<object>();

export function issueTenantReceipt(result: TenantAcceptanceResult): Readonly<TenantAcceptanceResult> {
    const receipt = Object.freeze({ ...result });
    issued.add(receipt);
    return receipt;
}

export function isIssuedTenantReceipt(value: unknown): value is Readonly<TenantAcceptanceResult> {
    return typeof value === "object" && value !== null && issued.has(value);
}
