import type { PublicFinalizationResult } from "./invite-public-finalization.service";

/*
| P4 -> P5 WINNER AUTHORITY (R4.1.2D). Session issuance belongs to the one call whose P4 conditional update changed the Invite
| (`completedByThisCall === true`). That fact must not be something a caller can assert, so:
|  - P4 returns every result through `issueFinalizationResult`: a FROZEN copy registered in a WeakSet (provenance),
|  - and, only for the winner, the facts P5 needs (invite, claim token, user, school, membership) are held in a module-private WeakMap keyed by that
|    exact object. They are never readable from the result and never taken from a caller-supplied argument.
| A literal, a spread copy, a follower's `alreadyCompleted` result, or a result with a flipped flag has no entry, so P5 refuses it before any I/O.
| This is in-process provenance only (a result is never serialised); the database fence in P5 remains the authority on ownership.
*/
export interface WinnerAuthority {
    inviteId:     string;
    claimToken:   string;
    userId:       string;
    schoolId:     string;
    membershipId: string;
}

const issued  = new WeakSet<object>();
const winners = new WeakMap<object, Readonly<WinnerAuthority>>();

export function issueFinalizationResult(result: PublicFinalizationResult, authority: WinnerAuthority | null): Readonly<PublicFinalizationResult> {
    const frozen = Object.freeze({ ...result });
    issued.add(frozen);
    if (result.completedByThisCall) {
        if (!authority) throw new Error("a winning P4 result needs its authority");
        winners.set(frozen, Object.freeze({ ...authority }));
    }
    return frozen;
}

export const isIssuedFinalizationResult = (v: unknown): v is Readonly<PublicFinalizationResult> => typeof v === "object" && v !== null && issued.has(v);

/** The winner's facts, or null for anything that is not the object P4 returned to the winning call. */
export const winnerAuthorityOf = (v: unknown): Readonly<WinnerAuthority> | null => (typeof v === "object" && v !== null ? winners.get(v) ?? null : null);
