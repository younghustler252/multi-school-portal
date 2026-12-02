import { describe, expect, it } from "vitest";
import { formatDay, INVOICE_STATUS_BADGE, INVOICE_STATUS_TEXT } from "@/features/fees/lib/finance-labels";
import { paymentMethodText, PAYMENT_STATUS_BADGE, PAYMENT_STATUS_TEXT } from "@/features/payments/lib/payment-labels";

describe("finance labels", () => {
	it("every invoice status has a label and a badge", () => {
		for (const s of ["draft", "unpaid", "partial", "paid", "waived", "void"] as const) {
			expect(INVOICE_STATUS_TEXT[s]).toBeTruthy();
			expect(INVOICE_STATUS_BADGE[s]).toBeTruthy();
		}
	});
	it("every payment status has a label and a badge", () => {
		for (const s of ["PENDING", "AWAITING_CONFIRMATION", "CONFIRMED", "FAILED", "REVERSED"] as const) {
			expect(PAYMENT_STATUS_TEXT[s]).toBeTruthy();
			expect(PAYMENT_STATUS_BADGE[s]).toBeTruthy();
		}
	});
	it("an unknown payment method still reads", () => {
		expect(paymentMethodText("pos")).toBe("POS");
		expect(paymentMethodText("mobile_money")).toBe("mobile money");
	});
	it("formatDay keeps the calendar day whatever the timezone", () => {
		expect(formatDay("2026-11-05")).toBe("5 Nov 2026");
		expect(formatDay(null)).toBe("—");
		expect(formatDay("nonsense")).toBe("—");
	});
	it("formatDay refuses impossible calendar dates instead of shifting them", () => {
		for (const bad of ["2026-13-01", "2026-00-10", "2026-02-30", "2026-02-29", "2026-04-31", "2026-11-00", "2026-11-32", "1900-02-29"]) {
			expect(formatDay(bad), bad).toBe("—");
		}
		expect(formatDay("2026-02-30", "n/a")).toBe("n/a");
	});
	it("formatDay handles leap days and month ends", () => {
		expect(formatDay("2028-02-29")).toBe("29 Feb 2028");
		expect(formatDay("2000-02-29")).toBe("29 Feb 2000");
		expect(formatDay("2026-02-28")).toBe("28 Feb 2026");
		expect(formatDay("2026-04-30")).toBe("30 Apr 2026");
		expect(formatDay("2026-12-31")).toBe("31 Dec 2026");
		expect(formatDay("2026-11-05T23:30:00.000Z")).toBe("5 Nov 2026");
	});
});
