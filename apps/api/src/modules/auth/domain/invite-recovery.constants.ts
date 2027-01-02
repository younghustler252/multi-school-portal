/*
|--------------------------------------------------------------------------
| INVITATION ACCEPTANCE RECOVERY: TUNING CONSTANTS
|
| PROVISIONAL. These are the placeholder values named in the R4.1.1 design (decision D6, section 6.4). They are NOT
| approved production values: R4.1.2 must measure bcrypt cost, P2/P3/P4 p99 under load, pool-wait time and the
| deployment's HTTP / proxy request limits before they are fixed.
|--------------------------------------------------------------------------
*/

/** How long one claim is valid. Compared against the DATABASE clock (UTC), never an application-server clock. */
export const INVITE_CLAIM_LEASE_SECONDS = 60;

/** Interactive public-database transaction used by P2 (fence + user write). No bcrypt, mail or network call runs inside it. */
export const INVITE_P2_TX_TIMEOUT_MS  = 10_000;
export const INVITE_P2_TX_MAX_WAIT_MS = 5_000;

/** `Invite.lastError` holds a short machine code only. */
export const INVITE_LAST_ERROR_PATTERN = /^[A-Z0-9_]{1,64}$/;

/**
 * P3 (tenant acceptance transaction). PROVISIONAL, same status as the constants above (design D6, section 6.4 rule 2).
 * Safe-start rule (section 6.4 rule 8): P3 may begin only if the lease has at least TIMEOUT + SAFETY_MARGIN left on the DATABASE clock; otherwise
 * the lease is renewed first. Max wait is the time allowed to obtain a tenant connection (5 per tenant pool), which is spent BEFORE the timeout starts.
 */
export const INVITE_P3_TX_TIMEOUT_MS  = 15_000;
export const INVITE_P3_TX_MAX_WAIT_MS = 5_000;
export const INVITE_P3_SAFETY_MARGIN_SECONDS = 5;
/** Remaining lease P3 requires before it starts: tenant transaction timeout + pool wait + safety margin. */
export const INVITE_P3_MIN_REMAINING_SECONDS = Math.ceil((INVITE_P3_TX_TIMEOUT_MS + INVITE_P3_TX_MAX_WAIT_MS) / 1000) + INVITE_P3_SAFETY_MARGIN_SECONDS;

/**
 * P4 (public finalization transaction). PROVISIONAL, same status as the constants above (design D6, section 6.4 rules 7 to 9). The transaction is
 * short (lock, three small writes, one conditional update); the timeout is deliberately generous until P4 durations are measured under load.
 * Safe-start rule: P4 begins only with at least TIMEOUT + POOL WAIT + SAFETY MARGIN of lease left on the DATABASE clock, otherwise the lease is renewed first.
 */
export const INVITE_P4_TX_TIMEOUT_MS  = 10_000;
export const INVITE_P4_TX_MAX_WAIT_MS = 5_000;
export const INVITE_P4_SAFETY_MARGIN_SECONDS = 5;
export const INVITE_P4_MIN_REMAINING_SECONDS = Math.ceil((INVITE_P4_TX_TIMEOUT_MS + INVITE_P4_TX_MAX_WAIT_MS) / 1000) + INVITE_P4_SAFETY_MARGIN_SECONDS;

/** P5 (session issuance). PROVISIONAL like the rest. One short public transaction (two locks, one insert); there is no lease renewal at this boundary (a COMPLETED invite cannot be renewed), so P5 simply must finish inside what remains of the lease. */
export const INVITE_P5_TX_TIMEOUT_MS  = 10_000;
export const INVITE_P5_TX_MAX_WAIT_MS = 5_000;

/** R4.1.2F sweep. PROVISIONAL. Rows of each phase handled per run; rows are processed one at a time. */
export const INVITE_SWEEP_BATCH_SIZE = 50;
/** Extra wait for a repeatedly failing USER_READY row: base * (2^(attempts - 1) - 1) after lease expiry, never more than the cap. */
export const INVITE_SWEEP_BACKOFF_BASE_SECONDS = 60;
export const INVITE_SWEEP_BACKOFF_MAX_SECONDS  = 3600;
