// route/<provider>/<model>: every active text route of the catalogue, once plain and once streamed,
// using the tools and the reasoning the mapping has.
import { casesWith, CLOCK, SYSTEM, WEATHER } from "../lib/cases.mjs";
import { REASONING, speak, TOOL_CALLS } from "../lib/formats.mjs";
import { textRoutes } from "../lib/providers.mjs";

const { chat } = casesWith({ env: "all", expect: 200 });

const QUESTION = { role: "user", content: "How is the weather in Zürich?" };

/** An effort the mapping takes: medium where it can be chosen, else the middle of its list. */
export const effortOf = ({ reasoningEfforts: efforts }) =>
	!efforts || efforts.includes("medium")
		? "medium"
		: efforts[Math.floor(efforts.length / 2)];

for (const { provider, model, mapping } of textRoutes) {
	const { tools, reasoning, streaming, maxOutput = 4096 } = mapping;
	const body = {
		model: `${provider}/${model.id}`,
		messages: [SYSTEM, QUESTION],
		...(tools && { tools: [WEATHER, CLOCK] }),
		...(reasoning && { reasoning_effort: effortOf(mapping) }),
	};
	const upstream = speak({
		reasoning: reasoning ? REASONING : [],
		tools: tools ? TOOL_CALLS : [],
	});
	const name = `route/${body.model}`;
	// Models for enterprises need a signed licence, which a test cannot have: the refusal it is.
	const options = { upstream, expect: model.enterpriseOnly ? 403 : 200 };
	if (streaming !== "only") {
		const extra = { temperature: 0.4, max_tokens: Math.min(maxOutput, 3000) };
		chat(name, { ...body, ...extra }, options);
	}
	if (streaming) {
		const streamed = { ...options, coldOnly: true };
		chat(`${name}-stream`, { ...body, stream: true }, streamed);
	}
}
