import { formatPerMillion } from "@llmgateway/shared/airside-billing";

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

export function formatRegionalPrices(entries: unknown[]) {
	return entries.flatMap((entry) => {
		if (
			!entry ||
			typeof entry !== "object" ||
			!("region" in entry) ||
			typeof entry.region !== "string"
		) {
			return [];
		}
		const details = [
			"inputPrice" in entry &&
				typeof entry.inputPrice === "string" &&
				`input ${formatPerMillion(entry.inputPrice)}`,
			"outputPrice" in entry &&
				typeof entry.outputPrice === "string" &&
				`output ${formatPerMillion(entry.outputPrice)}`,
			"cachedInputPrice" in entry &&
				typeof entry.cachedInputPrice === "string" &&
				`cached input ${formatPerMillion(entry.cachedInputPrice)}`,
			"requestPrice" in entry &&
				typeof entry.requestPrice === "string" &&
				`$${entry.requestPrice} per request`,
		]
			.filter(Boolean)
			.join(" · ");
		return [{ region: entry.region, details }];
	});
}
