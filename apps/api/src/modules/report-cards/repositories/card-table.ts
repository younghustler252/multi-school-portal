import type { Prisma } from "../../../generated/tenant";
import { CardSnapshot } from "../domain/report-card.policy";

/*
| The ReportCard table as the report card code sees it, typed from the GENERATED Prisma client (REM-014): the columns, the includes and the
| delegate all come from the schema, so a column added to the schema reaches this code without a hand-written copy to keep in step.
| Only type imports are used here, so this file still pulls no database code into unit tests.
*/
export const CARD_INCLUDE = {
    student: { select: { id: true, firstName: true, lastName: true, admissionNumber: true } },
    class:   { select: { id: true, name: true, classTeacherId: true, branchId: true } },
    term:    { select: { id: true, name: true, session: { select: { id: true, name: true } } } },
} as const satisfies Prisma.ReportCardInclude;

/** One ReportCard row, every column. */
export type CardRow = Prisma.ReportCardGetPayload<object>;
/** A card with the student, class and term that the lists and the family projection need (CARD_INCLUDE). */
export type CardWithRefs = Prisma.ReportCardGetPayload<{ include: typeof CARD_INCLUDE }>;
/** The generated delegate of the card table. */
export type CardTable = Prisma.ReportCardDelegate;
/** Compile-time guard: if the schema loses a column the report card code relies on, `npm run build` fails here (the project has no separate type-test suite). */
type Expect<T extends true> = T;
export type _CardRowKeepsRevisionColumns = Expect<"releasedRevisionId" | "openRevisionId" | "snapshot" | "classId" extends keyof CardRow ? true : false>;
/** The card table of a tenant client or of a transaction. */
export const cardTable = (client: { reportCard: CardTable }): CardTable => client.reportCard;

export const snapshotOf = (row: { snapshot: unknown }): CardSnapshot | null => {
    const s = row.snapshot as CardSnapshot | null;
    return s && typeof s === "object" && Array.isArray(s.fingerprint) && s.result ? s : null;
};
