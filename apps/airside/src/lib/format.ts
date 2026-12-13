import Decimal from "decimal.js";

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

export { formatCompactNumber as formatCompact } from "@llmgateway/shared/number-format";

export function formatUsd(value: number): string {
	return new Intl.NumberFormat("en-US", {
		style: "currency",
		currency: "USD",
		maximumFractionDigits: value < 10 ? 2 : 0,
	}).format(value);
}

/** A decimal USD amount string (e.g. "-12.50") to the cent. */
export function formatUsdCents(value: string): string {
	return new Intl.NumberFormat("en-US", {
		style: "currency",
		currency: "USD",
		minimumFractionDigits: 2,
		maximumFractionDigits: 2,
	}).format(Number(value));
}

/** Render a per-token price string (e.g. "2e-6") as USD per million tokens. */
export function formatPerMillion(price: string | null | undefined): string {
	if (!price) {
		return "—";
	}
	const value = Number(price);
	if (!Number.isFinite(value)) {
		return "—";
	}
	const perMillion = value * 1_000_000;
	return `$${perMillion.toLocaleString("en-US", {
		maximumFractionDigits: perMillion < 1 ? 3 : 2,
	})}/M`;
}

export function formatPercent(fraction: number): string {
	return `${Math.round(fraction * 100)}%`;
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
