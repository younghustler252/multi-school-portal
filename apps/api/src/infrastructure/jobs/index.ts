

export const initWorkers = (): void => {
    require("./workers/provision-schema.worker");
    require("./workers/notification.worker");
    require("./workers/automation.worker");
    require("./workers/event-reminders.worker");
    require("./workers/billing.worker");
    require("./workers/school-lifecycle.worker");
    require("./workers/term-life-cycle-worker");
    require("./workers/payment-reconciliation.worker")
    require("./workers/ledger-integrity.worker")
    require("./workers/recurring-expenses.worker")
    require("./workers/class-pdf.worker")
    require("./workers/report-document.worker")
    require("./workers/report-export.worker").startReportExportWorker()
    require("./workers/audit-outbox.worker")
    require("./workers/webhook-retry.worker")
    console.log("✅ Background workers started");
};