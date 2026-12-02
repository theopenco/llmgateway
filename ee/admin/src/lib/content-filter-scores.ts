export const CSAM_CATEGORY = "sexual/minors";

/** The gateway's tier thresholds when no env override is set. */
export const DEFAULT_TIER_THRESHOLDS: Record<string, number> = {
	strict: 0.5,
	lenient: 0.9,
};

export const TIER_THRESHOLD_CANDIDATES = [0.3, 0.5, 0.75, 0.9, 0.95];

/** Requests scoring above `threshold`; null unless it is a bucket edge. */
export function countAbove(
	buckets: number[],
	edges: number[],
	threshold: number,
): number | null {
	const index = edges.indexOf(threshold);
	if (index === -1) {
		return null;
	}
	return buckets.slice(index + 1).reduce((sum, count) => sum + count, 0);
}

export function bucketLabels(edges: number[]): string[] {
	return [
		`≤ ${edges[0]}`,
		...edges.slice(1).map((edge, i) => `${edges[i]}–${edge}`),
		`> ${edges[edges.length - 1]}`,
	];
}

export function sumBuckets(histograms: { buckets: number[] }[]): number[] {
	const total: number[] = [];
	for (const { buckets } of histograms) {
		buckets.forEach((count, i) => {
			total[i] = (total[i] ?? 0) + count;
		});
	}
	return total;
}
