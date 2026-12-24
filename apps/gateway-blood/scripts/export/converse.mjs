/** What `src/converse.blood` has to know about a mapping, found by calling the TypeScript. */
import { isDeepStrictEqual } from "node:util";

import { requestBody } from "./google.mjs";

/**
 * What the module, or another part of the gateway, knows how to handle. A property that is not listed
 * leaves the mapping to TypeScript.
 */
const KNOWN = new Set([
	...["test", "providerId", "externalId", "region", "regions"],
	...["inputPrice", "outputPrice", "cachedInputPrice", "requestPrice"],
	...["cacheWriteInputPrice", "cacheWriteInputPrice1h", "pricingTiers"],
	...["cacheReadInputPrice", "minCacheableTokens", "contextSize", "maxOutput"],
	...["reasoning", "reasoningEfforts", "reasoningMaxTokens", "streaming"],
	...["vision", "tools", "jsonOutput", "jsonOutputSchema"],
	...["supportedParameters", "supportedToolChoices", "maxTemperature"],
	...["supportsAssistantPrefill", "deprecatedAt", "deactivatedAt"],
	...["stability", "dataPolicy", "crossRegionProfiles"],
]);
const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const TOOLS = [
	{
		type: "function",
		function: {
			name: "f",
			description: "d",
			parameters: { type: "object", properties: { a: { type: "string" } } },
		},
	},
];
const TOOL_CHOICES = {
	auto: ["auto", undefined],
	none: ["none", undefined],
	required: ["required", { any: {} }],
	function: [
		{ type: "function", function: { name: "f" } },
		{ tool: { name: "f" } },
	],
};
const HOUR = { providerCacheAutoTtl: "1h" };
const POINT = { cachePoint: { type: "default" } };
const HOUR_POINT = { cachePoint: { type: "default", ttl: "1h" } };
const LONGEST = 100_000;

/** `wireTraits` of a mapping, or `undefined` when TypeScript does something the module does not. */
export async function describe(model, mapping) {
	if (
		Object.keys(mapping).some(
			(key) => mapping[key] !== undefined && !KNOWN.has(key),
		)
	) {
		return undefined;
	}
	const send = async (options, content = "u") =>
		await requestBody(model, mapping, [{ role: "user", content }], options);
	const contentOf = async (length, options) =>
		(await send(options, "x".repeat(length))).messages[0].content;

	let cacheableLength;
	let cachesForAnHour = false;
	const [, point] = await contentOf(LONGEST, {});
	if (point) {
		const [, hour] = await contentOf(LONGEST, HOUR);
		cachesForAnHour = isDeepStrictEqual(hour, HOUR_POINT);
		if (
			!isDeepStrictEqual(point, POINT) ||
			!(cachesForAnHour || isDeepStrictEqual(hour, POINT))
		) {
			return undefined;
		}
		let low = 1;
		cacheableLength = LONGEST;
		while (low < cacheableLength) {
			const middle = Math.floor((low + cacheableLength) / 2);
			if ((await contentOf(middle, {})).length > 1) {
				cacheableLength = middle;
			} else {
				low = middle + 1;
			}
		}
	}

	const efforts = [];
	for (const name of EFFORTS) {
		const { thinking } =
			(await send({ reasoning_effort: name })).additionalModelRequestFields ??
			{};
		const { type, budget_tokens: budget, ...rest } = thinking ?? {};
		if (
			Object.keys(rest).length > 0 ||
			![undefined, "enabled", "disabled"].includes(type)
		) {
			return undefined;
		}
		efforts.push({ name, budget, disables: type === "disabled" });
	}

	const choices = [];
	for (const [mode, [tool_choice, sent]] of Object.entries(TOOL_CHOICES)) {
		const { toolChoice } = (await send({ tools: TOOLS, tool_choice }))
			.toolConfig;
		if (toolChoice !== undefined) {
			if (!isDeepStrictEqual(toolChoice, sent)) {
				return undefined;
			}
			choices.push(mode);
		}
	}

	const claude = model.family === "anthropic";
	const takesBudget = mapping.reasoningMaxTokens === true;
	const everything = await send({
		stream: true,
		tools: TOOLS,
		tool_choice: "auto",
		parallel_tool_calls: true,
		temperature: 0.5,
		max_tokens: 100,
		top_p: 0.99,
		stop: claude ? ["x", " "] : "x",
		seed: 7,
		...(takesBudget && { reasoning_max_tokens: 1500 }),
	});
	const { temperature, stopSequences } = everything.inferenceConfig;
	const expected = {
		messages: [{ role: "user", content: [{ text: "u" }] }],
		toolConfig: {
			tools: [
				{
					toolSpec: {
						name: "f",
						description: "d",
						inputSchema: { json: TOOLS[0].function.parameters },
					},
				},
			],
		},
		inferenceConfig: {
			temperature,
			maxTokens: takesBudget ? 2500 : 100,
			topP: 0.99,
			...(stopSequences && { stopSequences: ["x"] }),
		},
		...(takesBudget && {
			additionalModelRequestFields: {
				thinking: { type: "enabled", budget_tokens: 1500 },
			},
		}),
	};
	// Key order is part of the bytes sent.
	if (
		JSON.stringify(everything) !== JSON.stringify(expected) ||
		![0.5, 1].includes(temperature)
	) {
		return undefined;
	}
	return {
		claude,
		cacheableLength,
		cachesForAnHour,
		efforts,
		takesBudget,
		takesTemperature: !takesBudget || temperature === 1,
		takesStop: stopSequences !== undefined,
		choices,
	};
}
