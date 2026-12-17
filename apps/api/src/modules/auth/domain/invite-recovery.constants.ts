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
