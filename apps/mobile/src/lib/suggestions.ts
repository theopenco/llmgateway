import { sum } from "@/lib/sum";

/** A few ideas that differ from one visit to the next. */
export function pickIdeas(
	items: readonly string[],
	count: number,
	seed: number,
) {
	return Array.from(
		{ length: Math.min(count, items.length) },
		(_, index) => items[sum(seed * 7, index * 13) % items.length],
	).filter((item, index, all) => all.indexOf(item) === index);
}
