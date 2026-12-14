export type EnterprisePaymentMethod = "wire" | "crypto" | "other" | "card";

export const ENTERPRISE_PAYMENT_METHOD_LABELS: Record<
	EnterprisePaymentMethod,
	string
> = {
	wire: "Wire transfer",
	crypto: "Crypto",
	other: "Other",
	// Charged to a saved card through a Stripe invoice; recorded by webhook.
	card: "Card (Stripe)",
};

const TRANSACTION_PAYMENT_METHOD_LABELS: Record<string, string> = {
	...ENTERPRISE_PAYMENT_METHOD_LABELS,
	paypal: "PayPal",
};

/** Label for `transaction.paymentMethod` (manual payments, enterprise deals). */
export function transactionPaymentMethodLabel(
	paymentMethod: string | null | undefined,
): string | null {
	if (!paymentMethod) {
		return null;
	}
	return TRANSACTION_PAYMENT_METHOD_LABELS[paymentMethod] ?? paymentMethod;
}
