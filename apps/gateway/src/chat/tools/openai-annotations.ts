import type { Annotation } from "./types.js";

/**
 * OpenAI requires `title`, `start_index` and `end_index` on every
 * `url_citation`, and strict clients reject one without them. A source with no
 * position in the text gets the empty span 0–0 and its URL as title.
 */
export function toOpenAiAnnotations(annotations: Annotation[]): Annotation[] {
	return annotations.map((annotation) =>
		annotation.type === "url_citation"
			? {
					...annotation,
					url_citation: {
						...annotation.url_citation,
						title: annotation.url_citation.title ?? annotation.url_citation.url,
						start_index: annotation.url_citation.start_index ?? 0,
						end_index: annotation.url_citation.end_index ?? 0,
					},
				}
			: annotation,
	);
}
