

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
    require("./report-export.runner").startReportExportRunner()
    require("./workers/audit-outbox.worker")
    require("./workers/webhook-retry.worker")
    require("./workers/analytics-refresh.worker")
    require("./workers/invite-reconciliation.worker")
    require("./workers/auth-welcome.worker")
    console.log("✅ Background workers created");
};