/**
 * Parses staff-entered dollar thresholds. Amounts are separated by spaces or
 * new lines; commas and "$" are formatting, so "$5,500" is one amount.
 */
export function parseThresholds(input: string): number[] {
	return input
		.split(/\s+/)
		.map((part) => part.replace(/[$,]/g, ""))
		.filter(Boolean)
		.map(Number);
}
