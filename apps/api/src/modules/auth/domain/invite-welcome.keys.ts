/*
| R4.1.2E (P6). The welcome email's identity.
|
| LOGICAL dedupe key (design 6.3 P6, section 9): `welcome:<inviteId>`. It is what the design, the job payload (`dedupeKey`), the logs and the tests call the job.
| PHYSICAL BullMQ job id: `welcome_<inviteId>`. BullMQ rejects a custom id containing ":" ("Custom Id cannot contain :", verified against bullmq 5.79 on real
| Redis), so the colon is encoded as "_". The mapping is one-to-one for the id alphabet accepted below, so two invites can never share a physical id and one
| invite can only ever have one: the physical id IS the dedupe mechanism (a second `add` with an existing id is ignored by BullMQ while the first job still exists).
*/
const SAFE_INVITE_ID = /^[A-Za-z0-9-]{1,64}$/;

function assertSafe(inviteId: string): void {
    // An id outside this alphabet could make two logical keys collapse onto one physical id (or smuggle ":"): refuse rather than "encode" it.
    if (typeof inviteId !== "string" || !SAFE_INVITE_ID.test(inviteId)) throw new Error("welcome email: invite id has an unsupported shape");
}

export const welcomeDedupeKey = (inviteId: string): string => { assertSafe(inviteId); return `welcome:${inviteId}`; };
export const welcomeJobId     = (inviteId: string): string => { assertSafe(inviteId); return `welcome_${inviteId}`; };
