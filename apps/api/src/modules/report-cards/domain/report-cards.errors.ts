import { AppError, NotFoundError, ForbiddenError } from "../../../shared/errors/domain.errors";

/* Report card errors. Codes are stable; the frontend switches on them. */
export const reportCardErrors = {
    notFound:         () => new NotFoundError("Report card"),
    classNotFound:    () => new NotFoundError("Class"),
    termNotFound:     () => new AppError("There is no current term. Pick a term", 409, true, "REPORT_CARDS_NO_TERM"),
    cannotSee:        () => new ForbiddenError("You cannot see this class"),
    notAllowed:       (what: string) => new ForbiddenError(`You are not allowed to ${what}`),
    notYourClass:     () => new ForbiddenError("Only the class teacher of this class (or an administrator) can do this"),
    nothingPublished: () => new AppError("No mark sheet of this class is published for this term yet, so there is nothing to build a report card from", 409, true, "REPORT_CARDS_NOTHING_PUBLISHED"),
    notEditable:      (status: string) => new AppError(`This report card is ${status}. Take it back to draft before changing it`, 409, true, "REPORT_CARD_NOT_EDITABLE", { status }),
    templateUnavailable: (why: string) => new AppError(why, 409, true, "REPORT_CARD_TEMPLATE_UNAVAILABLE"),
    illegalTransition: (from: string, to: string) => new AppError(`A report card revision cannot go from ${from} to ${to}`, 409, true, "REPORT_CARD_ILLEGAL_TRANSITION", { from, to }),
    reasonRequired:   (what: string) => new AppError(`Please say why you want to ${what}`, 400, true, "REPORT_CARD_REASON_REQUIRED"),
    revisionLocked:   (status: string) => new AppError(`This report card has a revision that is ${status}. It cannot be rebuilt until it is back in draft`, 409, true, "REPORT_CARD_REVISION_LOCKED", { status }),
    openRevisionExists: () => new AppError("This report card already has a revision being prepared. Finish or discard it first", 409, true, "REPORT_CARD_OPEN_REVISION_EXISTS"),
    positionReconciliationBlocked: (blocked: { cardId: string; studentId: string; status: string }[]) => new AppError(`This release changes class positions, but ${blocked.length} other report card(s) are already in review and cannot be updated. Return or finish them first, then release again`, 409, true, "REPORT_CARD_POSITION_RECONCILIATION_BLOCKED", { blocked: blocked.slice(0, 50) }),
    notReleased:      () => new AppError("This report card has no released version", 409, true, "REPORT_CARD_NOT_RELEASED"),
    notBackfilled:    () => new AppError("This report card was made before revisions existed and has not been migrated yet", 409, true, "REPORT_CARD_NOT_BACKFILLED"),
    sourceLockMissing: (classId: string, termId: string) => new AppError("The class could not be locked for release. Nothing was released, please try again", 409, true, "REPORT_CARD_SOURCE_LOCK_MISSING", { classId, termId }),
    noPdf:            () => new AppError("This report card has no content yet. Generate it first", 409, true, "REPORT_CARD_EMPTY"),
};
