import { isValidIanaTimeZone } from "../domain/time-zone";

/*
| PLATFORM ANALYTICS: REPORTING TIME ZONE (R5.2.1 / S1, owner decision D5).
| The platform's reporting zone is PlatformSettings.defaultTimezone; when the settings row is missing or the value is not a valid IANA
| zone the zone is "Africa/Lagos". This is a READ-ONLY reader, on purpose:
|   - it does NOT use PlatformSettingsRepository.find(), which creates the singleton row when it is missing (a write on a read path);
|   - it selects only defaultTimezone and never creates, updates or upserts anything;
|   - it does not extend the platform settings entity or DTO (GET /platform/settings is public and does not expose this field).
*/
export const PLATFORM_FALLBACK_TIMEZONE = "Africa/Lagos";

/** "platform_settings": the stored value was used. "fallback": the row was missing or the stored value was not a valid IANA zone. */
export type PlatformTimeZoneSource = "platform_settings" | "fallback";
export interface PlatformReportingTimeZone { effective: string; source: PlatformTimeZoneSource }

/** The one read this service performs; the real PrismaClient satisfies it structurally. */
export interface PlatformSettingsTimeZoneReader {
    platformSettings: { findFirst(args: { select: { defaultTimezone: true } }): Promise<{ defaultTimezone: string | null } | null> };
}
interface Dependencies { prismaClient: PlatformSettingsTimeZoneReader }

export class PlatformAnalyticsSettingsService {
    constructor(private readonly d: Dependencies) {}

    async reportingTimeZone(): Promise<PlatformReportingTimeZone> {
        const row = await this.d.prismaClient.platformSettings.findFirst({ select: { defaultTimezone: true } });
        const stored = row?.defaultTimezone;
        if (typeof stored === "string" && isValidIanaTimeZone(stored)) return { effective: stored, source: "platform_settings" };
        return { effective: PLATFORM_FALLBACK_TIMEZONE, source: "fallback" };
    }
}
