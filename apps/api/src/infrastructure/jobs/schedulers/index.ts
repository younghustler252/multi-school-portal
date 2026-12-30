import { schedulePaymentReconciliation } from "./payment-reconciliation.scheduler";
import { retireSubscriptionExpiry } from "./subscription-expiry-scheduler";
import { scheduleBilling } from "../queues/billing.queue";
import { scheduleSchoolLifecycle } from "../queues/school-lifecycle.queue";
import { scheduleTermLifecycle } from "../queues/term-lifecycle.queue";
import { scheduleAutomationTick } from "../queues/automation.queue";
import { scheduleEventReminderTick } from "../queues/event-reminders.queue";
import { scheduleLedgerIntegrity } from "../queues/ledger-integrity.queue";
import { scheduleAuditOutbox } from "../queues/audit-outbox.queue";
import { scheduleWebhookRetry } from "../queues/webhook-retry.queue";
import { scheduleRecurringExpenses } from "../queues/recurring-expenses.queue";
import { scheduleAnalyticsRefresh } from "../queues/analytics-refresh.queue";

export const initSchedulers = async (): Promise<void> => {
    await schedulePaymentReconciliation();
    await retireSubscriptionExpiry();
    await scheduleBilling();
    await scheduleSchoolLifecycle();
    await scheduleTermLifecycle();
    await scheduleAutomationTick();
    await scheduleEventReminderTick();
    await scheduleLedgerIntegrity();
    await scheduleRecurringExpenses();
    await scheduleAuditOutbox();
    await scheduleWebhookRetry();
    await scheduleAnalyticsRefresh();

    console.log("⏰ Job schedulers initialized");
};