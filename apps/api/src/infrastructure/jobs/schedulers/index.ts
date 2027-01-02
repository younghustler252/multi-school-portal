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
import { scheduleInviteReconciliation } from "../queues/invite-reconciliation.queue";

/**
 * Registers every recurring scheduler, one after the other. With `signal`, it checks for cancellation before each registration, so a
 * shutdown that arrives mid-way stops after the registration that is already running (which is awaited, never abandoned).
 */
export const initSchedulers = async ({ signal }: { signal?: AbortSignal } = {}): Promise<void> => {
    const stopIfCancelled = () => signal?.throwIfAborted();

    stopIfCancelled(); await schedulePaymentReconciliation();
    stopIfCancelled(); await retireSubscriptionExpiry();
    stopIfCancelled(); await scheduleBilling();
    stopIfCancelled(); await scheduleSchoolLifecycle();
    stopIfCancelled(); await scheduleTermLifecycle();
    stopIfCancelled(); await scheduleAutomationTick();
    stopIfCancelled(); await scheduleEventReminderTick();
    stopIfCancelled(); await scheduleLedgerIntegrity();
    stopIfCancelled(); await scheduleRecurringExpenses();
    stopIfCancelled(); await scheduleAuditOutbox();
    stopIfCancelled(); await scheduleWebhookRetry();
    stopIfCancelled(); await scheduleAnalyticsRefresh();
    stopIfCancelled(); await scheduleInviteReconciliation();

    console.log("⏰ Job schedulers initialized");
};
