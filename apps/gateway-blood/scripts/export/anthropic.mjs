/**
 * What `src/anthropic.blood` has to know about a mapping, read off the bodies the compiled TypeScript
 * makes for it. `golden/anthropic/generate.mjs` records the bodies of one mapping per set of traits;
 * here every other mapping with the same traits has to get the same bodies, or it is left out.
 */
import { renamesDeveloper } from "./roles.mjs";
import { resolved } from "./uncovered.mjs";

const importPackage = async (path) =>
	await import(new URL(`../../../../packages/${path}`, import.meta.url).href);
const importTool = async (name) =>
	await import(
		new URL(`../../../gateway/dist/chat/tools/${name}.js`, import.meta.url).href
	);

const { getProviderApiTransport, getRequestApiFormat } = await importPackage(
	"actions/dist/provider-api-format.js",
);
const { prepareRequestBody } = await importPackage(
	"actions/dist/prepare-request-body.js",
);
const { anthropicRequestNeedsEffortBeta, anthropicThinkingBetas } =
	await importTool("anthropic-effort-beta");
const { validateModelCapabilities } = await importTool(
	"validate-model-capabilities",
);

/** Set on a mapping as requests that search see it, where they take another API (`webSearchApiFormat`). */
export const FOR_SEARCHES = Symbol("for searches");

/** The provider `chat.ts` shapes requests for: Claude on Bedrock is shaped as `anthropic`. */
export const transportOf = (mapping) =>
	getProviderApiTransport(
		mapping.providerId,
		getRequestApiFormat(mapping, mapping[FOR_SEARCHES] === true),
	);
const searchOf = (mapping) =>
	mapping[FOR_SEARCHES] ? { type: "web_search" } : undefined;

/** Whose signatures it takes back. */
const signerOf = (mapping) =>
	mapping.providerId === "aws-bedrock"
		? mapping.providerId
		: transportOf(mapping);

function withoutSearch(body) {
	const tools = body.tools.filter(
		({ type }) => !type?.startsWith("web_search"),
	);
	return { ...body, tools: tools.length > 0 ? tools : undefined };
}

/**
 * The body TypeScript sends for a validated chat request, called like `chat.ts` does. `project` is
 * the project's cache setting. Works on a copy, because some branches write into their input.
 */
export async function bodyOf(model, mapping, request, project = {}) {
	const copy = structuredClone(request);
	const search = searchOf(mapping);
	const body = await prepareRequestBody(
		transportOf(mapping),
		model.id,
		mapping.region ?? null,
		mapping.externalId,
		copy.messages,
		copy.stream === true,
		copy.temperature,
		copy.max_tokens,
		copy.top_p,
		copy.frequency_penalty,
		copy.presence_penalty,
		copy.response_format,
		copy.tools,
		copy.tool_choice,
		copy.reasoning_effort,
		mapping.reasoning === true, // supportsReasoning
		true, // isProd
		20, // maxImageSizeMB
		null, // userPlan
		undefined, // sensitive_word_check
		undefined, // image_config
		copy.effort,
		false, // imageGenerations
		search,
		copy.reasoning?.max_tokens,
		false, // useResponsesApi
		undefined, // prompt_cache_key
		undefined, // prompt_cache_retention
		project.cacheMode ?? "auto",
		undefined, // n
		undefined, // service_tier
		undefined, // verbosity
		undefined, // prompt_cache_options
		undefined, // session_id
		undefined, // reasoning_context
		SAFETY_IDENTIFIER,
		resolved(mapping),
		undefined, // reasoning_mode
		project.cacheTtl ?? "5m",
		copy.parallel_tool_calls,
		undefined, // webSearchFormat
		false, // forwardCacheControl
		false, // keepUnsetToolStrict
		copy.stop,
		copy.seed,
	);
	return search ? withoutSearch(body) : body;
}

/** Stands for the organization's identifier in every probe. */
export const SAFETY_IDENTIFIER = "org-identifier";

const user = (content) => ({ role: "user", content });
const tool = (name, over = {}) => ({
	type: "function",
	function: {
		name,
		parameters: { type: "object", properties: {} },
	},
	...over,
});
/** An answer that opens with thinking `provider` has signed. */
export const thoughtBy = (provider) => ({
	role: "assistant",
	content: "Yes.",
	reasoning_details: [
		{
			type: "reasoning.text",
			text: "Hm.",
			signature: `${provider}:sig`,
			format: "anthropic-claude-v1",
			block_index: 0,
		},
	],
});
const TOOL_CHOICES = [
	["auto", "auto", undefined],
	["none", "none", "none"],
	["required", "required", "any"],
	["function", { type: "function", function: { name: "a" } }, "tool"],
];

/** The smallest length in 1..limit for which `holds` answers true, or `undefined`. */
async function smallest(limit, holds) {
	if (!(await holds(limit))) {
		return undefined;
	}
	let [low, high] = [0, limit];
	while (high - low > 1) {
		const middle = Math.floor((low + high) / 2);
		if (await holds(middle)) {
			high = middle;
		} else {
			low = middle;
		}
	}
	return high;
}

function takesBudget(model, mapping) {
	try {
		validateModelCapabilities(model, model.id, mapping.providerId, {
			reasoning_max_tokens: 2000,
		});
		return true;
	} catch {
		return false;
	}
}

async function traitsOf(model, mapping) {
	const body = async (request, project) =>
		await bodyOf(
			model,
			mapping,
			{ messages: [user("Hi")], ...request },
			project,
		);
	const plain = await body({ stop: ["x"] });
	const thinking = await body({
		reasoning_effort: "high",
		messages: [user("Hi"), thoughtBy(signerOf(mapping)), user("Go")],
	});
	const thoughtless = await body({
		messages: [user("Hi"), { role: "assistant", content: "Yes." }, user("Go")],
	});
	const cacheableLength = await smallest(200_000, async (length) => {
		const { system } = await body({
			messages: [{ role: "system", content: "s".repeat(length) }, user("Hi")],
		});
		return system[0].cache_control !== undefined;
	});
	const long = "s".repeat(cacheableLength ?? 1);
	const hour = await body(
		{ messages: [{ role: "system", content: long }, user("Hi")] },
		{ cacheTtl: "1h" },
	);
	const late = await body({
		messages: [user("Hi"), { role: "system", content: "Late." }],
	});
	const callers = await body({
		tools: [tool("a", { allowed_callers: ["direct"] })],
	});
	const fetcher = await body({
		tools: [{ type: "web_fetch", web_fetch_type: "web_fetch_20250910" }],
	});
	const fetched = await body({
		messages: [
			user("Hi"),
			{
				role: "assistant",
				content: "Read.",
				anthropic_native_blocks: [
					{ type: "server_tool_use", id: "a", name: "web_fetch", input: {} },
				],
			},
			user("Go on."),
		],
	});
	const added = await body({
		messages: [{ ...user("Hi"), loads_tools: ["a"] }],
		tools: [tool("a")],
	});
	const toolChoices = [];
	for (const [mode, choice, type] of TOOL_CHOICES) {
		const sent = await body({ tools: [tool("a")], tool_choice: choice });
		if (sent.tool_choice?.type === type) {
			toolChoices.push(mode);
		}
	}
	const thinks = mapping.reasoning === true;
	const least = await leastOutput(model, mapping);
	const { max_tokens: limited } = await bodyOf(
		model,
		{ ...mapping, maxOutput: 5000 },
		{ messages: [user("Hi")] },
	);
	const [replayed] = thinking.messages[1].content;
	// Only the thinking of a model that is a Claude or thinks goes back.
	// An empty one takes its place where every answer has to open with some.
	const dropsThinking =
		replayed.type !== "thinking" || (!thinks && replayed.signature === "");
	if (dropsThinking ? thinks : replayed.signature !== "sig") {
		return undefined;
	}
	const transport = transportOf(mapping);
	const bindsThinking = thinking.thinking?.block_binding !== undefined;
	if (
		anthropicThinkingBetas(transport, thinking).length !==
		(bindsThinking ? 1 : 0)
	) {
		return undefined;
	}
	return {
		signer: signerOf(mapping),
		// Every earlier answer opens with thinking, even an unsigned or an empty one.
		fillsThinking:
			thoughtless.messages[1].content[0].type === "thinking" || undefined,
		dropsThinking: dropsThinking || undefined,
		ignoresLimit:
			(mapping.maxOutput !== undefined && limited !== 5000) || undefined,
		cacheableLength,
		marksLongTexts:
			(await body({ messages: [user(long)] })).messages[0].content[0]
				.cache_control !== undefined,
		cachesForAnHour: hour.system[0].cache_control?.ttl === "1h",
		adaptive: thinking.thinking?.type === "adaptive",
		canStopThinking:
			(await body({ reasoning_effort: "none" })).thinking?.type === "disabled",
		takesTemperature: thinks && thinking.temperature === 1,
		fixedTemperature: plain.temperature,
		leastOutput: least,
		takesBudget: takesBudget(model, mapping),
		// chat.ts answers 400 when the list lacks it.
		takesEffort: mapping.supportedParameters?.includes("effort") === true,
		takesStop: plain.stop_sequences !== undefined,
		takesLateSystem: late.messages.at(-1).role === "system",
		addsTools: added.messages.length === 2 || undefined,
		toolChoices,
		sendsUser: plain.metadata?.user_id === SAFETY_IDENTIFIER,
		sendsCallers: callers.tools[0].allowed_callers !== undefined,
		sendsWebFetch: fetcher.tools?.length === 1,
		forgetsWebFetch: fetched.messages[1].content.length === 1,
		bindsThinking,
		namesBetas: anthropicRequestNeedsEffortBeta(transport, {
			thinking: { type: "adaptive" },
		}),
		modelInUrl: plain.model === undefined,
		version: plain.anthropic_version,
	};
}

/** Requests that touch every trait, for telling mappings apart. */
const COMPARED = [
	{ stream: true, temperature: 0.5, max_tokens: 50, stop: "x", seed: 1 },
	{ top_p: 0.5, frequency_penalty: 1, presence_penalty: 1 },
	{ reasoning_effort: "none" },
	{ reasoning_effort: "minimal", top_p: 0.99, max_tokens: 1500 },
	{ reasoning_effort: "medium", temperature: 0 },
	{ reasoning_effort: "xhigh" },
	{ reasoning_effort: "max", max_tokens: 2000 },
	{ reasoning: { max_tokens: 500_000 } },
	{ effort: "low" },
	{ effort: "medium", reasoning_effort: "high" },
	{
		tools: [
			tool("a", {
				function: { name: "a", description: "A", strict: true },
				eager_input_streaming: true,
				defer_loading: true,
			}),
		],
		parallel_tool_calls: false,
	},
	{
		response_format: {
			type: "json_schema",
			json_schema: {
				name: "n",
				schema: { type: "object", properties: { a: { minimum: 1 } } },
			},
		},
	},
	{ response_format: { type: "json_object" } },
	{
		messages: [
			{ role: "system", content: "s".repeat(30_000) },
			user("Hi"),
			{
				role: "assistant",
				content: null,
				tool_calls: [
					{
						id: "1",
						type: "function",
						function: { name: "a", arguments: "{}" },
					},
				],
			},
			{ role: "tool", tool_call_id: "1", content: "done" },
			{ role: "developer", content: "Be brief." },
		],
	},
];

async function bodiesOf(model, mapping) {
	const bodies = [];
	for (const request of COMPARED) {
		const body = await bodyOf(model, mapping, {
			messages: [user("Hi")],
			...request,
		});
		if (body.model !== undefined && body.model !== mapping.externalId) {
			return undefined;
		}
		bodies.push({ ...body, model: undefined });
	}
	return JSON.stringify(bodies);
}

/** What some models are let write at least, whatever the caller asks for. */
async function leastOutput(model, mapping) {
	const { max_tokens: least } = await bodyOf(model, mapping, {
		messages: [user("Hi")],
		max_tokens: 1,
	});
	return least > 1 ? least : undefined;
}

/** Bodies by the traits, and what else of a mapping shapes them. */
const known = new Map();

/** What sets a mapping's bodies apart, besides the model's name. */
export const kindOf = (mapping, traits) =>
	JSON.stringify([
		traits,
		mapping.maxOutput,
		mapping.reasoning === true,
		mapping.jsonOutput === true,
		mapping.jsonOutputSchema === true,
	]);

export async function describe(model, mapping) {
	if (model.supportsSystemRole === false) {
		// The probes tell the system something. Nothing here goes by the name of a model that is no Claude.
		const traits = await describe(
			{ ...model, id: "", supportsSystemRole: true },
			mapping,
		);
		return (
			traits && { ...traits, leastOutput: await leastOutput(model, mapping) }
		);
	}
	const traits = await traitsOf(model, mapping);
	if (traits === undefined) {
		return undefined;
	}
	const renames = await renamesDeveloper(mapping, (one, messages) =>
		bodyOf(model, one, { messages }),
	);
	const kind = `${kindOf(mapping, traits)} ${renames}`;
	const bodies = await bodiesOf(model, mapping);
	if (!known.has(kind)) {
		known.set(kind, bodies);
	}
	return bodies !== undefined && known.get(kind) === bodies
		? traits
		: undefined;
}
