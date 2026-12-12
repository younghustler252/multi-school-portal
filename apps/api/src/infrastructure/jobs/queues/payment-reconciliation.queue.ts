import { createQueue } from "../lifecycle/resource-registry";
import { redisConnection } from "../connection";

/*
|--------------------------------------------------------------------------
| PAYMENT RECONCILIATION QUEUE
|--------------------------------------------------------------------------
*/

export interface PaymentReconciliationJobData {
    runAt: string;
}

export const paymentReconciliationQueue =
    createQueue<PaymentReconciliationJobData>(
        "payment-reconciliation",
        {
            connection: redisConnection,
        },
    );
