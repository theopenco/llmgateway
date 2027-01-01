import Decimal from "decimal.js";

/** How an Airside carrier's upstream usage is settled. Set by admins only. */
export const AIRSIDE_BILLING_MODES = ["payg", "postpaid", "payout"] as const;

export type AirsideBillingMode = (typeof AIRSIDE_BILLING_MODES)[number];

export const AIRSIDE_BILLING_MODE_LABELS: Record<AirsideBillingMode, string> = {
	payg: "Pay-as-you-go",
	postpaid: "Post-billing",
	payout: "Payout",
};

export const AIRSIDE_BILLING_MODE_DESCRIPTIONS: Record<
	AirsideBillingMode,
	string
> = {
	payg: "LLM Gateway holds an account on the carrier's platform with a card on auto top-up, so usage is charged as it happens.",
	postpaid:
		"LLM Gateway holds an account on the carrier's platform set to post-paid. The carrier invoices on the 1st for the previous month and LLM Gateway pays once a month.",
	payout:
		"The carrier supplies the API key and invoices LLM Gateway on the 1st for the previous month. LLM Gateway pays out in USD by ACH or wire, weekly or monthly.",
};

/**
 * Billing modes the gateway settles by paying the carrier once a month, so
 * each gets a monthly statement: payout carriers are paid out, postpaid
 * carriers invoice us and the statement records what to pay.
 */
export const AIRSIDE_STATEMENT_BILLING_MODES = [
	"postpaid",
	"payout",
] as const satisfies readonly AirsideBillingMode[];

/**
 * Monthly payout statement lifecycle: the worker refreshes `draft` statements
 * from traffic rollups; `approved` freezes the amounts; `paid` records the
 * manual wire.
 */
export const AIRSIDE_PAYOUT_STATUSES = ["draft", "approved", "paid"] as const;

export type AirsidePayoutStatus = (typeof AIRSIDE_PAYOUT_STATUSES)[number];

export const AIRSIDE_PAYOUT_STATUS_LABELS: Record<AirsidePayoutStatus, string> =
	{
		draft: "Preview",
		approved: "Approved",
		paid: "Paid",
	};

/** What is left to pay out: billed traffic less the gateway fee, adjusted. */
export function airsidePayoutAmount(statement: {
	grossAmount: Decimal.Value;
	gatewayFeeAmount: Decimal.Value;
	adjustmentAmount: Decimal.Value;
}): Decimal {
	return new Decimal(statement.grossAmount)
		.minus(statement.gatewayFeeAmount)
		.plus(statement.adjustmentAmount);
}

// Daily rollups trail traffic, so a statement is approvable only once the
// worker has refreshed it this long after the period closed.
const AIRSIDE_PAYOUT_SETTLE_HOURS = 24;
const HOUR_MS = 60 * 60 * 1000;
export const AIRSIDE_PAYOUT_SETTLE_MS = AIRSIDE_PAYOUT_SETTLE_HOURS * HOUR_MS;

export function isAirsidePayoutSettled(statement: {
	periodEnd: string | Date;
	computedAt: string | Date;
}): boolean {
	return (
		new Date(statement.computedAt).getTime() >=
		new Date(statement.periodEnd).getTime() + AIRSIDE_PAYOUT_SETTLE_MS
	);
}

/** The UTC calendar month before `now`: [start, end). */
export function previousUtcMonth(now: Date): { start: Date; end: Date } {
	const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
	const start = new Date(
		Date.UTC(end.getUTCFullYear(), end.getUTCMonth() - 1, 1),
	);
	return { start, end };
}

const DECIMAL_PRICE = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

function parseFare(price: string | null | undefined) {
	if (!price || !DECIMAL_PRICE.test(price) || !Number.isFinite(Number(price))) {
		return null;
	}
	const Fare =
		price.length > Decimal.precision
			? Decimal.clone({ precision: price.length })
			: Decimal;
	return new Fare(price);
}

/** Render a per-token price string (e.g. "2e-6") as USD per million tokens. */
export function formatPerMillion(price: string | null | undefined): string {
	const value = parseFare(price);
	if (!value) {
		return "—";
	}
	const perMillion = value.times(1_000_000);
	if (perMillion.gt(0) && perMillion.lt(0.001)) {
		return `$${perMillion.toSignificantDigits(3)}/M`;
	}
	return `$${perMillion.toNumber().toLocaleString("en-US", {
		maximumFractionDigits: perMillion.lt(1) ? 3 : 2,
	})}/M`;
}

/**
 * Prices are stored per token, but nobody reasons in `0.3e-6`. The dialogs
 * take dollars per million tokens and convert on the way in and out.
 */
export function perTokenToPerMillion(price: string | null | undefined): string {
	return parseFare(price)?.times(1_000_000).toString() ?? "";
}

export function perMillionToPerToken(input: string): string {
	const price = input.trim();
	const value = parseFare(price);
	if (!value) {
		return price;
	}
	if (value.isZero()) {
		return "0";
	}
	const coefficient = value.toString();
	return coefficient.includes("e")
		? value.div(1_000_000).toString()
		: `${coefficient}e-6`;
}
