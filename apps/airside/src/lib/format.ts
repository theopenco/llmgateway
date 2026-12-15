export {
	formatPerMillion,
	perMillionToPerToken,
	perTokenToPerMillion,
} from "@llmgateway/shared/airside-billing";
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

export function formatPercent(fraction: number): string {
	return `${Math.round(fraction * 100)}%`;
}
