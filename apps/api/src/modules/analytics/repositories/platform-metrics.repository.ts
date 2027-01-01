/*
| PLATFORM METRICS SOURCE (R5.2.3 / S3, extended by R5.2.4 / S4). PUBLIC database only: School, User, UserSchool, PlatformMember and, for
| S4, Plan, Subscription, SubscriptionInvoice, PaymentAttempt, CapturedPaymentException. It returns EXACT counts (no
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

/* ---------- S4: subscription and revenue metrics (money is integer kobo carried as a decimal STRING: sums are bigint in the database) ---------- */
export const LIVE_SUBSCRIPTION_STATUSES = ["trialing", "active", "past_due"] as const;
export type LiveSubscriptionStatus = typeof LIVE_SUBSCRIPTION_STATUSES[number];
export const ATTEMPT_METHODS = ["checkout", "saved_card", "manual"] as const;
export type AttemptMethodKey = typeof ATTEMPT_METHODS[number];
export const UNATTRIBUTED_REASONS = ["no_qualifying_attempt", "multiple_qualifying_attempts", "attempt_amount_differs"] as const;
export type UnattributedReasonKey = typeof UNATTRIBUTED_REASONS[number];
export const EXCEPTION_KINDS = ["paid_on_void", "duplicate_payment", "amount_mismatch", "superseded", "coupon_exhausted"] as const;
export type ExceptionKindKey = typeof EXCEPTION_KINDS[number];
export const EXCEPTION_RESOLUTIONS = ["refunded", "applied_manually", "dismissed"] as const;
export type ExceptionResolutionKey = typeof EXCEPTION_RESOLUTIONS[number];

/** An amount in kobo (decimal string, never a JS number) with the number of invoices or rows behind it. */
export interface MoneyCount { amountKobo: string; count: number }

export interface SubscriptionDistributionCounts {
    /** Schools with exactly one counted live subscription (the latest live row per school; released schools excluded). */
    total: number;
    /** Schools by plan name. Custom plans are folded into one `custom` cell (a custom plan can be named after one school). Zero cells for active catalog plans are included. */
    byPlan: Array<{ plan: string; schools: number }>;
    /** Schools by the status of that one row; all three live keys always present. */
    byStatus: Record<LiveSubscriptionStatus, number>;
}

/** P-9 for one range: what was counted and how it splits. By construction `total` = sum(byMethod) + sum(unattributed). */
export interface CashCollectedCounts {
    total: MoneyCount;
    byMethod: Record<AttemptMethodKey, MoneyCount>;
    unattributed: Record<UnattributedReasonKey, MoneyCount>;
}
/** P-10 for one range. `uncollectible` is part of `billed`, shown separately; `voided` is not part of `billed`. */
export interface BilledCounts { billed: MoneyCount; voided: MoneyCount; uncollectible: MoneyCount }
/** P-11: open snapshot (by kind), created in the range (by kind) and resolved in the range (by resolution). */
export interface ExceptionCounts {
    open: Record<ExceptionKindKey, MoneyCount>;
    created: Record<ExceptionKindKey, MoneyCount>;
    resolved: Record<ExceptionResolutionKey, MoneyCount>;
}

export interface PlatformMetricsRepository {
    schoolSnapshot(): Promise<SchoolSnapshotCounts>;
    /** P-3: one entry per range, in order. `created` = all School rows created in the range, `stillPresent` = those with deletedAt IS NULL. */
    schoolRegistrations(ranges: readonly InstantRange[]): Promise<RegistrationCounts[]>;
    userSnapshot(): Promise<UserSnapshotCounts>;
    /** P-5 flow: User.createdAt in each range, in order. */
    newIdentities(ranges: readonly InstantRange[]): Promise<number[]>;

    /** S4 P-6 (snapshot). */
    subscriptionDistribution(): Promise<SubscriptionDistributionCounts>;
    /** S4 P-9: one entry per range, in order (`paidAt` in the range). */
    cashCollected(ranges: readonly InstantRange[]): Promise<CashCollectedCounts[]>;
    /** S4 P-10: one entry per range, in order (`issuedAt` in the range). */
    billed(ranges: readonly InstantRange[]): Promise<BilledCounts[]>;
    /** S4 P-11 for one range (open snapshot ignores it). */
    exceptions(range: InstantRange): Promise<ExceptionCounts>;
}
