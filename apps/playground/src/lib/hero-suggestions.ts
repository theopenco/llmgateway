import {
	heroSuggestionGroups,
	type HeroSuggestionGroup,
} from "@llmgateway/shared/lounge-suggestions";
import { randomInt } from "@llmgateway/shared/random";

export {
	audioStudioSuggestions,
	canvasSuggestions,
	heroSuggestionGroups,
	videoStudioSuggestions,
	type HeroSuggestionGroup,
} from "@llmgateway/shared/lounge-suggestions";

export type HeroSuggestions = Record<HeroSuggestionGroup, readonly string[]>;

export function sampleSuggestions(
	items: readonly string[],
	count: number,
): readonly string[] {
	const shuffled = [...items];

	for (let i = shuffled.length - 1; i > 0; i--) {
		const j = randomInt(0, i + 1);
		const current = shuffled[i]!;
		shuffled[i] = shuffled[j]!;
		shuffled[j] = current;
	}

	return shuffled.slice(0, count);
}

export function getRandomHeroSuggestionGroups(): HeroSuggestions {
	return {
		Create: sampleSuggestions(heroSuggestionGroups.Create, 5),
		Explore: sampleSuggestions(heroSuggestionGroups.Explore, 5),
		Code: sampleSuggestions(heroSuggestionGroups.Code, 5),
		"Image gen": sampleSuggestions(heroSuggestionGroups["Image gen"], 5),
	};
}
