import { createQueue } from "../lifecycle/resource-registry";
import { redisConnection } from "../connection";

/*
|--------------------------------------------------------------------------
| SUBSCRIPTION EXPIRY QUEUE
|--------------------------------------------------------------------------
| Processes subscription expiry, renewal, grace-period and downgrade checks.
|--------------------------------------------------------------------------
*/

export interface SubscriptionExpiryJobData {
    runAt: string;
}

export const subscriptionExpiryQueue =
    createQueue<SubscriptionExpiryJobData>(
        "subscription-expiry",
        {
            connection: redisConnection,
        },
    );