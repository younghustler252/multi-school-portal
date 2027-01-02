import type { Job } from "bullmq";
import type { AuthWelcomeJob } from "../../../modules/auth/domain/invite-welcome.constants";
import type { InviteWelcomeDeliveryService, WelcomeDeliveryOutcome } from "../../../modules/auth/services/invite-welcome-delivery.service";

/** What the processor needs: something that can deliver one job's data. Production resolves it from the container, tests pass their own. */
export type WelcomeDeliveryResolver = () => Promise<Pick<InviteWelcomeDeliveryService, "deliver">>;

const fromContainer: WelcomeDeliveryResolver = async () => {
    const { container } = await import("../../../container");
    return container.createScope().resolve<InviteWelcomeDeliveryService>("inviteWelcomeDeliveryService");
};

/**
 * The `auth-welcome` job processor. No tenant context is opened (the job needs none). A skip completes the job (nothing to retry, the diagnostic has been
 * logged); a delivery failure throws a sanitised error so the job is recorded as failed. The return value is a status word only: never an address or content.
 */
export async function processAuthWelcomeJob(job: Job<AuthWelcomeJob>, resolve: WelcomeDeliveryResolver = fromContainer): Promise<WelcomeDeliveryOutcome> {
    const service = await resolve();
    return service.deliver(job.data);
}
