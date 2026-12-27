/**
 * Whether `src/responses_agent.blood` writes the bodies TypeScript sends to a mapping over Perplexity's Agent API.
 * Everything it has to know is in the catalogue, so there are no traits, only a check with a body of each kind.
 */
import { isDeepStrictEqual } from "node:util";

import { bodyOf } from "./search.mjs";
import { isBare } from "./uncovered.mjs";

const EVERYTHING = {
	messages: [{ role: "user", content: "u" }],
	stream: true,
	temperature: 0.5,
	max_tokens: 3,
	top_p: 0.9,
	frequency_penalty: 0.1,
	presence_penalty: 0.2,
	reasoning_effort: "low",
	response_format: {
		type: "json_schema",
		json_schema: { schema: { type: "object" }, strict: true },
	},
	stop: ["x"],
	seed: 7,
};

export async function describe(model, mapping) {
	const body = await bodyOf(model, mapping, EVERYTHING);
	// Without a mapping TypeScript looks at the catalogue's all the same.
	const searches = isBare(mapping)
		? body.tools !== undefined
		: mapping.webSearch;
	const known = {
		model: mapping.externalId,
		input: [{ role: "user", content: [{ type: "input_text", text: "u" }] }],
		...(searches && {
			tools: [{ type: "web_search" }],
			tool_choice: "required",
		}),
		...(mapping.reasoning && { reasoning: { effort: "low" } }),
		stream: true,
		temperature: 0.5,
		top_p: 0.9,
		max_output_tokens: 3,
		text: {
			format: {
				type: "json_schema",
				name: "response",
				schema: { type: "object" },
			},
		},
	};
	return isDeepStrictEqual(body, known)
		? { searches: (isBare(mapping) && searches) || undefined }
		: undefined;
}
