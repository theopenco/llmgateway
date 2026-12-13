import { writeFileSync } from "node:fs";

import { featuredComparisons } from "@/lib/model-comparisons";
import publishedSlugs from "@/lib/published-model-comparisons.json";

const slugs = new Set(publishedSlugs);
for (const pair of featuredComparisons) {
	slugs.add(pair.slug);
}

if (slugs.size !== publishedSlugs.length) {
	writeFileSync(
		"src/lib/published-model-comparisons.json",
		JSON.stringify(Array.from(slugs).sort(), null, "\t") + "\n",
	);
}
