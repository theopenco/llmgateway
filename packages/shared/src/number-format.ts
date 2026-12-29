const numberFormatter = new Intl.NumberFormat("en-US");
const compactNumberFormatter = new Intl.NumberFormat("en-US", {
	notation: "compact",
	maximumFractionDigits: 1,
});

/** Stable digit grouping across server rendering and browser locales. */
export function formatNumber(value: number | bigint): string {
	return numberFormatter.format(value);
}

/** Compact counts for chart axes and summaries, including unit rollover. */
export function formatCompactNumber(value: number): string {
	return compactNumberFormatter.format(value).replace("K", "k");
}

/** A file's size, e.g. "4.3 MB". */
export function formatBytes(bytes: number): string {
	if (bytes < 1024) {
		return `${bytes} B`;
	}
	if (bytes < 1024 * 1024) {
		return `${(bytes / 1024).toFixed(1)} KB`;
	}
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatChartValue(
	value: number | string | (number | string)[],
): string {
	if (Array.isArray(value)) {
		return value.map(formatChartValue).join(", ");
	}
	return typeof value === "number" ? formatNumber(value) : value;
}
