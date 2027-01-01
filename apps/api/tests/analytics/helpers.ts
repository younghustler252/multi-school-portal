import { Access, Scope } from "../../src/foundation/access.service";
import type { EntitlementsReader } from "../../src/modules/analytics/services/analytics-entitlements.service";

/** A school staff Access holding the given permissions (key -> scope) in the given branches. */
export const staff = (perms: Record<string, Scope>, branches: string[] = [], grantsAll = false): Access =>
    new Access("school", "user-1", "m1", "STAFF", "staff-1", new Set(), grantsAll, new Map(Object.entries(perms)) as never, new Set(branches));

export const guardian = (perms: Record<string, Scope>): Access =>
    new Access("school", "user-g", "m2", "GUARDIAN", "g-1", new Set(), false, new Map(Object.entries(perms)) as never, new Set());

type Row = { bool?: boolean; limit?: number | null };

/** A fake of the existing EntitlementsService: a plan is just a map of feature key -> value. A school with no plan has planId null. */
export const fakeEntitlements = (values: Record<string, Row> | null, calls: string[] = []): EntitlementsReader => ({
    async checkFeature(_school: string, key: string) {
        calls.push(`check:${key}`);
        return { allowed: values !== null && values[key]?.bool === true };
    },
    async getForSchool() {
        calls.push("get");
        return { planId: values === null ? null : "plan-1", values: new Map(Object.entries(values ?? {}).map(([k, v]) => [k, { bool: v.bool ?? null, limit: v.limit === undefined ? null : v.limit }])) };
    },
});

const FULL_BOOLS = { "analytics.basic": { bool: true }, "analytics.advanced": { bool: true }, "analytics.attendance": { bool: true }, "analytics.academic": { bool: true }, "analytics.finance": { bool: true }, "analytics.exports": { bool: true }, "modules.fees": { bool: true } };

/** The approved default plans, as plan-entitlement data (the tests never name a plan in code under test). */
export const STARTER_PLAN: Record<string, Row> = { "analytics.basic": { bool: true }, "analytics.lookback_days": { limit: 90 }, "analytics.max_date_range_days": { limit: 31 }, "modules.fees": { bool: true } };
export const STANDARD_PLAN: Record<string, Row> = { ...FULL_BOOLS, "analytics.lookback_days": { limit: 365 }, "analytics.max_date_range_days": { limit: 366 }, "analytics.max_export_rows": { limit: 10_000 } };
export const PREMIUM_PLAN: Record<string, Row> = { ...FULL_BOOLS, "analytics.lookback_days": { limit: 1095 }, "analytics.max_date_range_days": { limit: 731 }, "analytics.max_export_rows": { limit: 50_000 } };
export const FREE_PLAN: Record<string, Row> = { "modules.attendance": { bool: true } };

export const ms = (iso: string): number => Date.parse(iso);

/** A PLATFORM-realm staff Access (admin host) holding the given permissions (key -> scope). `grantsAll` models a platform role with grantsAll. */
export const platformStaff = (perms: Record<string, Scope>, grantsAll = false): Access =>
    new Access("platform", "user-p", "pm1", null, null, new Set(), grantsAll, new Map(Object.entries(perms)) as never, new Set());
