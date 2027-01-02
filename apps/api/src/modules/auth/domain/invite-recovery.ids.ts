import { v5 as uuidV5 } from "uuid";

/*
|--------------------------------------------------------------------------
| DETERMINISTIC IDENTIFIERS FOR INVITATION ACCEPTANCE (R4.1.1 design 6.1)
|
| Membership id = UUIDv5(NAMESPACE_INVITE_MEMBERSHIP, invite.id).
|
| Why this cannot collide with anything else (proved by tests/auth/invite-tenant-acceptance.unit.test.ts):
|  - Every other Membership id is Prisma's `@default(uuid())`, a version-4 UUID. A v5 id carries version nibble 5, so the two sets are disjoint.
|  - The namespace is a fixed random UUID owned by this feature. Two different invites hash different names, so different ids (SHA-1; collision
|    resistance is irrelevant at this scale and an accidental clash would be caught by the verify-on-exists rule, which fails closed).
|  - The audit event id is derived differently (sha-256 of "audit:<key>") and lives in a different table (AuditOutbox / AuditLog), so the two never meet.
| NEVER change the namespace: existing Memberships are found by recomputing this id.
|--------------------------------------------------------------------------
*/
export const NAMESPACE_INVITE_MEMBERSHIP = "6f0d8c1e-3b7a-4c52-9e41-5a2d7b9f1c63";

export const inviteMembershipId = (inviteId: string): string => uuidV5(inviteId, NAMESPACE_INVITE_MEMBERSHIP);

/** AuditService.log idempotency key for the acceptance event; the audit id derived from it is what makes relay delivery idempotent. */
export const inviteAcceptedAuditKey = (inviteId: string): string => `invite-accepted:${inviteId}`;

/**
 * R4.1.2D (P5). The id (primary key) of the ONE refresh-token row an invitation may ever mint: UUIDv5(NAMESPACE_INVITE_SESSION, invite.id).
 * `RefreshToken.id` is the primary key, so a second P5 for the same invite fails on the database itself, whatever the application does.
 * Disjoint from every other refresh-token id (`randomUUID()`, version 4) by the version nibble. Never change the namespace.
 */
export const NAMESPACE_INVITE_SESSION = "c3a5e9d2-7f14-4b86-a0d3-8e1b6f42a975";
export const inviteSessionTokenId = (inviteId: string): string => uuidV5(inviteId, NAMESPACE_INVITE_SESSION);
