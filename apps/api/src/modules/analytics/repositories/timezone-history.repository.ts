export interface TimezoneHistoryRow { timezone: string; effectiveFrom: Date; effectiveTo: Date | null }

export interface RecordTimezoneChange {
    schoolId:       string;
    previousZone:   string;        // the zone before this change (used only to create the first row for a school that has none)
    newZone:        string;
    schoolCreatedAt: Date;         // start of the first row when none exists yet
    changedById:    string | null;
    at:             Date;          // when the change took effect
}

export interface ITimezoneHistoryRepository {
    /** A school's zone history, oldest first. Empty when none was recorded. */
    list(schoolId: string): Promise<TimezoneHistoryRow[]>;
    /** School.timezone, the CURRENT zone. null when the school does not exist. */
    currentZone(schoolId: string): Promise<{ timezone: string; createdAt: Date } | null>;
    /** Close the open row and start a new one, in one transaction. No-op when the zone did not change. */
    recordChange(input: RecordTimezoneChange): Promise<void>;
}
