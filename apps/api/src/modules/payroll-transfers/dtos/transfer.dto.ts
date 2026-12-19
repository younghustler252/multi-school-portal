import { z } from "zod";

const id = z.string().min(1).max(64);
const page = z.coerce.number().int().min(1).default(1);
const limit = z.coerce.number().int().min(1).max(200).default(50);
const STATUSES = ["PENDING", "SENDING", "PROCESSING", "UNKNOWN", "SUCCESS", "FAILED", "REVERSED", "CANCELLED"] as const;

/* Start the transfers of an approved run: which money account the salaries are paid out of. Amounts and bank details come from the approved run and pay profiles, never from the request. */
export const StartTransfersDto = z.object({ fromAccountId: id }).strict();
/* Pay by hand the payslips that cannot be paid by bank transfer (R3.2 decision 2). The reference is REQUIRED: it is the evidence (receipt, voucher or bank slip number). */
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use the format YYYY-MM-DD");
export const ManualPaymentsDto = z.object({
    payslipIds: z.array(id).min(1).max(200).refine(a => new Set(a).size === a.length, "A payslip can be listed only once"),
    accountId: id, paidOn: day.optional(),
    reference: z.string().trim().min(3, "Enter the payment reference (receipt, voucher or bank slip number)").max(100),
    note: z.string().trim().max(500).optional(),
}).strict();
export const RetryTransferDto = z.object({ useCurrentBankDetails: z.boolean().optional() }).strict();
export const ReconcileTransfersDto = z.object({ transferId: id.optional() }).strict();

export const ListTransfersQuery = z.object({ status: z.enum(STATUSES).optional(), runId: id.optional(), page, limit });

export type ManualPaymentsDtoType = z.infer<typeof ManualPaymentsDto>;
export type StartTransfersDtoType = z.infer<typeof StartTransfersDto>;
export type RetryTransferDtoType = z.infer<typeof RetryTransferDto>;
export type ReconcileTransfersDtoType = z.infer<typeof ReconcileTransfersDto>;
export type ListTransfersQueryType = z.infer<typeof ListTransfersQuery>;
