/*
| PLATFORM METRICS SOURCE (R5.2.3 / S3). PUBLIC database only: School, User, UserSchool, PlatformMember. It returns EXACT counts (no
| privacy rule is applied here: that is the use case's job) and never a row, id, name, email or any personal field.
| It has no tenant dependency by construction: nothing here imports a tenant client, context or the TenantAggregator.
*/
export const SCHOOL_STATUSES = ["pending", "active", "suspended", "deactivated"] as const;
export type SchoolStatusKey = typeof SCHOOL_STATUSES[number];
export const VERIFICATION_STATUSES = ["unverified", "under_review", "verified", "rejected"] as const;
export type VerificationKey = typeof VERIFICATION_STATUSES[number];

/** A half-open UTC range [startMs, endMs). */
export interface InstantRange { startMs: number; endMs: number }

export interface SchoolSnapshotCounts {
    /** P-1: School rows with deletedAt IS NULL. */
    total: number;
    /** P-2: the same rows grouped by status (all four keys always present). */
    byStatus: Record<SchoolStatusKey, number>;
    /** P-2: schemaProvisionedAt IS NULL among the same rows. */
    notProvisioned: number;
    /** P-4: the same rows grouped by verificationStatus (all four keys always present). */
    byVerification: Record<VerificationKey, number>;
}
export interface RegistrationCounts { created: number; stillPresent: number }

export interface UserSnapshotCounts {
    total: number; emailVerified: number; emailUnverified: number; active: number; inactive: number;
    /** PlatformMember.status = active. Reported separately; never subtracted from `total`. */
    platformMembers: number;
    /** Distinct UserSchool.userId whose school has deletedAt IS NULL. */
    linkedToSchool: number;
}

export interface PlatformMetricsRepository {
    schoolSnapshot(): Promise<SchoolSnapshotCounts>;
    /** P-3: one entry per range, in order. `created` = all School rows created in the range, `stillPresent` = those with deletedAt IS NULL. */
    schoolRegistrations(ranges: readonly InstantRange[]): Promise<RegistrationCounts[]>;
    userSnapshot(): Promise<UserSnapshotCounts>;
    /** P-5 flow: User.createdAt in each range, in order. */
    newIdentities(ranges: readonly InstantRange[]): Promise<number[]>;
}
