/**
 * What `src/chat_request.blood` has to know about a mapping that speaks OpenAI's chat completions, or
 * `undefined` when TypeScript shapes a request for it in a way that module does not write. Every fact
 * is read off the bodies the compiled `prepareRequestBody` builds. `expectedBody` then writes the
 * bodies from those facts alone, the way the Blood module does, and one byte of difference on any of
 * the requests below leaves the mapping out.
 */
import { isDeepStrictEqual } from "node:util";

import { resolved } from "./uncovered.mjs";

const importPackage = async (path) =>
	await import(new URL(`../../../../packages/${path}`, import.meta.url).href);
const { getProviderApiTransport, getUpstreamModelId } = await importPackage(
	"actions/dist/provider-api-format.js",
);
const { prepareRequestBody, hashPromptCacheKey, deriveConversationCacheKey } =
	await importPackage("actions/dist/prepare-request-body.js");

export const SAMPLING = [
	"temperature",
	"max_tokens",
	"top_p",
	"frequency_penalty",
	"presence_penalty",
];
const EFFORTS = [
	undefined,
	"none",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
];

/** The body TypeScript sends for `request`, a chat completions request without `model`. */
export async function send(model, mapping, request) {
	return await prepareRequestBody(
		getProviderApiTransport(mapping.providerId, mapping.apiFormat),
		model.id,
		mapping.region ?? null,
		getUpstreamModelId(
			mapping.providerId,
			model.id,
			mapping.externalId,
			mapping.region,
		),
		structuredClone(request.messages),
		request.stream ?? false,
		request.temperature,
		request.max_tokens,
		request.top_p,
		request.frequency_penalty,
		request.presence_penalty,
		structuredClone(request.response_format),
		structuredClone(request.tools),
		request.tool_choice,
		request.reasoning_effort,
		mapping.reasoning === true, // supportsReasoning
		true, // isProd
		undefined, // maxImageSizeMB
		undefined, // userPlan
		request.sensitive_word_check,
		undefined, // image_config
		undefined, // effort
		false, // imageGenerations
		undefined, // webSearchTool
		request.reasoning_max_tokens,
		false, // useResponsesApi
		request.prompt_cache_key,
		request.prompt_cache_retention,
		request.cache_control_mode,
		request.n,
		request.service_tier,
		request.verbosity,
		request.prompt_cache_options,
		request.session_id,
		undefined, // reasoning_context
		"org_probe", // safety_identifier
		resolved(mapping),
		undefined, // reasoning_mode
		undefined, // providerCacheAutoTtl
		request.parallel_tool_calls,
		undefined, // webSearchFormat
		undefined, // forwardCacheControl
		undefined, // keepUnsetToolStrict
		request.stop,
		request.seed,
	);
}

const text = (...parts) => parts.map((part) => ({ type: "text", text: part }));
const user = { role: "user", content: "u" };
const call = (id) => ({
	id,
	type: "function",
	function: { name: "f", arguments: '{"a":"b"}' },
});

const SCHEMA = {
	type: "object",
	properties: {
		default: { type: "string", format: "date", minLength: 1, default: "x" },
		list: {
			type: "array",
			items: { type: "object", properties: {} },
			uniqueItems: true,
			description: "d",
		},
	},
	default: {},
};
const REWRITTEN = {
	verbatim: SCHEMA,
	strict: {
		type: "object",
		properties: {
			default: { type: "string", default: "x" },
			list: {
				type: "array",
				items: { type: "object", properties: {}, additionalProperties: false },
				uniqueItems: true,
				description: "d",
			},
		},
		default: {},
		additionalProperties: false,
	},
	undefaulted: {
		type: "object",
		properties: {
			default: { type: "string", format: "date", minLength: 1 },
			list: {
				type: "array",
				items: { type: "object", properties: {} },
				uniqueItems: true,
				description: "d",
			},
		},
	},
	described: {
		type: "object",
		properties: {
			default: { type: "string", format: "date", minLength: 1, default: "x" },
			list: {
				type: "array",
				items: { type: "object", properties: {} },
				description: "d (uniqueItems: true)",
			},
		},
		default: {},
	},
};
const FORMAT = {
	type: "json_schema",
	json_schema: { name: "n", description: "d", schema: SCHEMA },
};
const TOOLS = [
	{
		type: "function",
		function: {
			name: "f",
			description: "d",
			parameters: SCHEMA,
			strict: false,
		},
	},
	{ type: "function", function: { name: "g", parameters: SCHEMA } },
];
/** The modes of `tool_choice`, by the names `supportedToolChoices` gives them. */
const CHOICES = {
	auto: "auto",
	none: "none",
	required: "required",
	function: { type: "function", function: { name: "f" } },
};

/** Earlier turns in every shape that some provider gets rewritten. */
const HISTORY = [
	{ role: "developer", content: "d" },
	{ role: "system", content: text("s", "") },
	user,
	{ role: "assistant", content: "a", reasoning: "r", reasoning_content: "c" },
	{ role: "assistant", content: "a", reasoning: "r" },
	{ role: "assistant", content: "a", reasoning_content: "" },
	{ role: "assistant", content: "a", name: "n" },
	{ role: "assistant", content: null, tool_calls: [call("1")] },
	{ role: "tool", content: "r", tool_call_id: "1" },
	{ role: "assistant", tool_calls: [call("2"), call("3")], reasoning: "r" },
	{ role: "tool", content: text("one", "", "two"), tool_call_id: "2" },
	{ role: "tool", content: "", name: "f", tool_call_id: "3" },
	{
		role: "assistant",
		content: "",
		tool_calls: [call("4")],
		reasoning: "r",
		reasoning_content: "c",
	},
	{ role: "tool", content: text(""), tool_call_id: "4" },
	{ role: "assistant", content: "a", tool_calls: [] },
	{
		role: "assistant",
		content: text("a"),
		tool_calls: [{ ...call("5"), extra_content: { google: {} } }],
		reasoning: "",
		reasoning_content: "",
		reasoning_details: [{ type: "reasoning.text", text: "t" }],
	},
	{ role: "tool", content: "r", tool_call_id: "5" },
	{ role: "assistant", content: " ", reasoning: "said nothing" },
	{
		role: "user",
		content: [
			{ type: "text", text: "u", cache_control: { type: "ephemeral" } },
			{
				type: "text",
				text: "u",
				extra_content: { google: { thought_signature: "t" } },
				cache_control: { type: "ephemeral", ttl: "1h" },
			},
		],
	},
];

/** How replayed reasoning reaches the provider; the first one that fits is taken. */
const REASONING_RULES = ["", "calls", "every"].flatMap((replays) =>
	(replays === "" ? [undefined] : ["", " ", undefined]).flatMap((filler) =>
		[
			[false, false],
			[true, false],
			[true, true],
		].map(([dropsReasoning, dropsReasoningContent]) => ({
			replaysReasoning: replays,
			reasoningFiller: filler,
			dropsReasoning,
			dropsReasoningContent,
		})),
	),
);

function withReplayedReasoning(traits, message) {
	const { reasoning, ...rest } = message;
	const every = traits.replaysReasoning === "every";
	if (
		message.reasoning_content ||
		(message.reasoning_content === "" && !every)
	) {
		return rest;
	}
	if (!every && !message.tool_calls?.length) {
		return message;
	}
	const replayed = reasoning || traits.reasoningFiller;
	return replayed === undefined
		? rest
		: { ...rest, reasoning_content: replayed };
}

function expectedMessage(traits, message, writesCache = true) {
	let sent = message;
	if (sent.role === "developer") {
		sent = { ...sent, role: traits.developerRole };
	} else if (sent.role === "system") {
		sent = { ...sent, role: traits.systemRole };
	}
	if (Array.isArray(sent.content)) {
		const parts = sent.content.map((part) => ({
			type: part.type,
			text: part.text,
			...(part.cache_control &&
				writesCache &&
				traits.keepsCacheMarkers && {
					cache_control: traits.keepsCacheTimes
						? part.cache_control
						: { type: "ephemeral" },
				}),
		}));
		const spoken = parts.filter((part) => part.text !== "");
		sent = {
			...sent,
			content: traits.dropsEmptyParts && spoken.length > 0 ? spoken : parts,
		};
	}
	if (sent.role === "assistant" && traits.replaysReasoning !== "") {
		sent = withReplayedReasoning(traits, sent);
	}
	const { reasoning_details: _, ...rest } = sent;
	if (traits.dropsReasoning) {
		delete rest.reasoning;
	}
	if (traits.dropsReasoningContent) {
		delete rest.reasoning_content;
	}
	if (rest.tool_calls) {
		rest.tool_calls = rest.tool_calls.map(
			({ extra_content: _extra, ...toolCall }) => toolCall,
		);
	}
	if (traits.fillsAnswers && rest.role === "assistant") {
		rest.content ??= "";
	}
	if (
		traits.joinsResultParts &&
		rest.role === "tool" &&
		Array.isArray(rest.content)
	) {
		rest.content = rest.content
			.map((part) => part.text)
			.filter(Boolean)
			.join("\n");
	}
	return rest;
}

const saysNothing = (message) =>
	message.role === "assistant" &&
	!message.tool_calls?.length &&
	(typeof message.content === "string"
		? message.content.trim() === ""
		: (message.content ?? []).every((part) => part.text.trim() === ""));

const tailKey = ({ reasoning_effort, reasoning_max_tokens }, shaped) =>
	`${reasoning_effort ?? ""}${reasoning_max_tokens === undefined ? "" : "+budget"}${shaped ? "+shaped" : ""}`;

/** The tail for a request: the one that fits most of what it asks for, the effort before the rest. */
function tailFor(tails, { reasoning_effort, reasoning_max_tokens }, shaped) {
	for (const effort of [reasoning_effort ?? "", ""]) {
		for (const budget of reasoning_max_tokens ? ["+budget", ""] : [""]) {
			for (const shape of shaped ? ["+shaped", ""] : [""]) {
				if (tails[`${effort}${budget}${shape}`]) {
					return tails[`${effort}${budget}${shape}`];
				}
			}
		}
	}
	return undefined;
}

function expectedFormat(rule, format) {
	if (format?.type !== "json_schema") {
		return format;
	}
	if (rule === "bare") {
		return { type: format.type, json_schema: { schema: SCHEMA } };
	}
	const { strict, schema: _, ...named } = format.json_schema;
	return {
		type: format.type,
		json_schema: {
			...named,
			schema: REWRITTEN[rule],
			...(rule === "strict"
				? { strict: true }
				: strict !== undefined && { strict }),
		},
	};
}

const expectedTools = (rule, tools) =>
	tools?.map(({ type, function: { strict, parameters: _, ...named } }) => ({
		type,
		function: {
			...named,
			parameters: REWRITTEN[rule],
			...(rule === "strict"
				? { strict: true }
				: strict !== undefined && { strict }),
		},
	}));

/** For models whose cache the caller can fill by hand: nothing else fills it where the project does not want that. */
function explicitCacheOptions({ cache_control_mode, prompt_cache_options }) {
	if (cache_control_mode !== "off" && prompt_cache_options) {
		return { prompt_cache_options };
	}
	return ![undefined, "auto"].includes(cache_control_mode)
		? { prompt_cache_options: { mode: "explicit" } }
		: {};
}

/** The text of the body `push_body` in chat_request.blood writes. */
function expectedBody(traits, request) {
	const messages = request.messages
		.filter((message) => !saysNothing(message))
		.map((message) =>
			expectedMessage(traits, message, request.cache_control_mode !== "off"),
		);
	const cached =
		request.cache_control_mode === "off"
			? undefined
			: ({
					caller:
						(request.prompt_cache_key ?? request.session_id) &&
						hashPromptCacheKey(request.prompt_cache_key ?? request.session_id),
					conversation:
						(request.prompt_cache_key ?? request.session_id)
							? hashPromptCacheKey(
									request.prompt_cache_key ?? request.session_id,
								)
							: deriveConversationCacheKey(messages),
				}[traits.cacheKey] ?? undefined);
	const tools = expectedTools(traits.toolSchemas, request.tools);
	const format = expectedFormat(traits.formatSchemas, request.response_format);
	const choices =
		request.reasoning_effort === "none" ? traits.quietChoices : traits.choices;
	const mode =
		typeof request.tool_choice === "object" ? "function" : request.tool_choice;
	const choice =
		request.tool_choice &&
		(choices.includes(mode) ? request.tool_choice : "auto");
	const tail = tailFor(
		traits.tails,
		request,
		tools !== undefined || format !== undefined,
	);
	if (tail.refusal !== undefined) {
		return tail.refusal;
	}
	const limit =
		request.max_tokens === undefined
			? undefined
			: Math.max(request.max_tokens, traits.leastMaxTokens ?? -Infinity);
	let budget = tail.budget;
	if (budget !== undefined) {
		budget = request.reasoning_max_tokens ?? budget;
		if (limit !== undefined && budget >= limit) {
			budget = Math.max(1, limit - 1);
		}
	}
	const head = JSON.stringify({
		model: traits.model,
		messages,
		stream: request.stream ?? false,
		tools,
		parallel_tool_calls: traits.sendsParallelToolCalls
			? request.parallel_tool_calls
			: undefined,
		tool_choice: choice || undefined,
		...(traits.quietsForcedTools &&
			tools &&
			(choice === "required" || typeof choice === "object") && {
				enable_thinking: false,
			}),
		...(traits.identifier && { [traits.identifier]: "org_probe" }),
		...(traits.cacheKey === "caller" && { prompt_cache_key: cached }),
		...(traits.cacheRetentions.includes(request.prompt_cache_retention) &&
			request.cache_control_mode !== "off" && {
				prompt_cache_retention: request.prompt_cache_retention,
			}),
		...(traits.explicitCache && explicitCacheOptions(request)),
		...(request.stream &&
			traits.asksForUsage && { stream_options: { include_usage: true } }),
		...(traits.cacheKey === "conversation" && { prompt_cache_key: cached }),
		response_format: format,
		temperature: traits.fixedTemperature ?? request.temperature,
		[traits.maxTokensName]: limit,
		top_p: request.top_p,
		...(!traits.dropsPenalties && {
			frequency_penalty: request.frequency_penalty,
			presence_penalty: request.presence_penalty,
		}),
		stop: traits.sendsStop ? request.stop : undefined,
		seed: traits.sendsSeed ? request.seed : undefined,
	});
	const verbosity =
		traits.sendsVerbosity && request.verbosity
			? `,"verbosity":"${request.verbosity}"`
			: "";
	return `${head.slice(0, -1)}${tail.json}${budget ?? ""}${verbosity}}`;
}

const HEAD_FIELDS = new Set([
	...["model", "messages", "stream", "tools", "parallel_tool_calls"],
	...["tool_choice", "safety_identifier", "user", "prompt_cache_key"],
	...["prompt_cache_retention", "stream_options", "response_format"],
	"prompt_cache_options",
	...[...SAMPLING, "max_completion_tokens", "stop", "seed"],
]);

/** What stands behind the sampling parameters: how the provider is told to think. */
function tailOf(body, budget) {
	const fields = Object.entries(body).filter(
		([name]) => !HEAD_FIELDS.has(name),
	);
	const json = fields
		.map(([name, value]) => `,${JSON.stringify(name)}:${JSON.stringify(value)}`)
		.join("");
	const last = fields.at(-1)?.[1];
	if (typeof last !== "number") {
		return { json };
	}
	return {
		json: json.slice(0, -String(last).length),
		// The caller's own budget is filled in later.
		budget: last === budget ? 0 : last,
	};
}

/** The tails for every way to ask for reasoning; those TypeScript refuses are missing. */
async function tailsOf(model, mapping) {
	const tails = {};
	for (const reasoning_max_tokens of [undefined, 777]) {
		for (const reasoning_effort of EFFORTS) {
			const asked = { reasoning_effort, reasoning_max_tokens };
			const said = (tail) =>
				tail && [
					tail.json,
					tail.refusal,
					// The caller's budget takes the place of any other.
					reasoning_max_tokens ? tail.budget !== undefined : tail.budget,
				];
			for (const extra of [
				{},
				{ tools: TOOLS },
				{ response_format: { type: "json_object" } },
			]) {
				let tail;
				try {
					const body = await send(model, mapping, {
						messages: [user],
						...asked,
						...extra,
					});
					tail = tailOf(body, reasoning_max_tokens);
				} catch (error) {
					tail = { json: "", refusal: error.message };
				}
				const shaped = Object.keys(extra).length > 0;
				if (
					!isDeepStrictEqual(said(tail), said(tailFor(tails, asked, shaped)))
				) {
					tails[tailKey(asked, shaped)] = tail;
				}
			}
		}
	}
	return tails;
}

const matches = (rewritten, found) =>
	Object.keys(rewritten).find(
		(rule) => JSON.stringify(rewritten[rule]) === JSON.stringify(found),
	);

async function choicesOf(model, mapping, reasoning_effort) {
	const sent = [];
	for (const [mode, tool_choice] of Object.entries(CHOICES)) {
		const body = await send(model, mapping, {
			messages: [user],
			tools: TOOLS,
			tool_choice,
			reasoning_effort,
		}).catch(() => undefined);
		if (isDeepStrictEqual(body?.tool_choice, tool_choice)) {
			sent.push(mode);
		}
	}
	return sent;
}

async function factsOf(model, mapping) {
	const body = async (request) =>
		await send(model, mapping, { messages: [user], ...request });
	const plain = await body({});
	const streamed = await body({ stream: true });
	const limited = await body({ max_tokens: 100 });
	const barely = await body({ max_tokens: 1 });
	const keyed = await body({ prompt_cache_key: "k" });
	const tooled = await body({ tools: TOOLS, parallel_tool_calls: false });
	// A deployment can take one of the two and not the other, or one only while it does not think.
	const forced = await Promise.all(
		[CHOICES.required, CHOICES.function].flatMap((tool_choice) =>
			[undefined, "none"].map((reasoning_effort) =>
				body({ tools: TOOLS, tool_choice, reasoning_effort }).catch(() => ({})),
			),
		),
	);
	const silenced = await body({
		tools: TOOLS,
		reasoning_effort: "none",
	}).catch(() => ({}));
	const formatted = await body({ response_format: FORMAT });
	const { messages } = await body({ messages: HISTORY });
	const heard = await body({
		messages: [
			{
				role: "user",
				content: [
					{ type: "input_audio", input_audio: { data: "a", format: "wav" } },
				],
			},
		],
	});
	const ended = await body({ stop: "x", seed: 1 });
	const checked = await body({ sensitive_word_check: { status: "DISABLE" } });
	const maxTokensName = ["max_tokens", "max_completion_tokens"].find(
		(name) => name in limited,
	);
	const retentions = [];
	for (const prompt_cache_retention of ["in_memory", "24h"]) {
		if ("prompt_cache_retention" in (await body({ prompt_cache_retention }))) {
			retentions.push(prompt_cache_retention);
		}
	}
	const facts = {
		model: plain.model,
		developerRole: messages[0].role,
		systemRole: messages[1].role,
		dropsEmptyParts: messages[1].content.length === 1,
		keepsCacheMarkers: "cache_control" in messages.at(-1).content[0],
		keepsCacheTimes:
			messages.at(-1).content[1].cache_control?.ttl !== undefined || undefined,
		fillsAnswers: messages.some(({ tool_calls, content }) =>
			tool_calls?.some(({ id }) => id === "1") ? content === "" : false,
		),
		joinsResultParts:
			messages.find(({ tool_call_id }) => tool_call_id === "2").content ===
			"one\ntwo",
		wrapsAudio: heard.messages[0].content[0].input_audio.data !== "a",
		identifier:
			["safety_identifier", "user"].find((name) => name in plain) ?? "",
		cacheKey:
			"prompt_cache_key" in plain
				? "conversation"
				: "prompt_cache_key" in keyed
					? "caller"
					: "",
		cacheRetentions: retentions,
		explicitCache:
			"prompt_cache_options" in (await body({ cache_control_mode: "off" })) ||
			undefined,
		asksForUsage: "stream_options" in streamed,
		maxTokensName,
		leastMaxTokens:
			barely[maxTokensName] === 1 ? undefined : barely[maxTokensName],
		fixedTemperature: plain.temperature,
		dropsPenalties:
			!("frequency_penalty" in (await body({ frequency_penalty: 0.1 }))) ||
			undefined,
		sendsStop: "stop" in ended,
		sendsSeed: "seed" in ended,
		sendsVerbosity:
			"verbosity" in (await body({ verbosity: "low" })) || undefined,
		checksWords: "sensitive_word_check" in checked || undefined,
		choices: await choicesOf(model, mapping),
		quietChoices: await choicesOf(model, mapping, "none"),
		sendsParallelToolCalls: "parallel_tool_calls" in tooled,
		quietsForcedTools:
			forced.some((sent) => "enable_thinking" in sent) &&
			!("enable_thinking" in tooled) &&
			!("enable_thinking" in silenced),
		toolSchemas: matches(REWRITTEN, tooled.tools?.[0].function.parameters),
		formatSchemas: isDeepStrictEqual(formatted.response_format?.json_schema, {
			schema: SCHEMA,
		})
			? "bare"
			: matches(REWRITTEN, formatted.response_format?.json_schema.schema),
		tails: await tailsOf(model, mapping),
	};
	const wanted = JSON.stringify(messages);
	const spoken = HISTORY.filter((message) => !saysNothing(message));
	const reasoning = REASONING_RULES.find(
		(rule) =>
			JSON.stringify(
				spoken.map((message) =>
					expectedMessage({ ...facts, ...rule }, message),
				),
			) === wanted,
	);
	return reasoning && { ...facts, ...reasoning };
}

const LONG = [
	{ role: "system", content: "s".repeat(20_000) },
	{ role: "user", content: "u".repeat(20_000) },
	{ role: "assistant", content: text("a") },
	{ role: "user", content: "", name: "n" },
];
const SAMPLED = {
	temperature: 0.5,
	max_tokens: 100,
	top_p: 0.9,
	frequency_penalty: 0.1,
	presence_penalty: 0.2,
	stop: ["a", "b"],
	seed: 7,
};

function* checks() {
	for (const stream of [false, true]) {
		yield { messages: [user], stream };
		yield { messages: LONG, stream, ...SAMPLED };
		yield { messages: HISTORY, stream, tools: TOOLS, session_id: "s" };
		yield {
			messages: HISTORY,
			stream,
			...SAMPLED,
			response_format: FORMAT,
			tools: TOOLS,
			cache_control_mode: "off",
			prompt_cache_key: "k",
			prompt_cache_retention: "in_memory",
		};
		yield {
			messages: LONG,
			stream,
			prompt_cache_key: "k",
			prompt_cache_retention: "24h",
			session_id: "s",
		};
	}
	for (const name of SAMPLING) {
		yield { messages: [user], [name]: SAMPLED[name] };
	}
	for (const cache_control_mode of ["auto", "passthrough", "off"]) {
		yield { messages: [user], cache_control_mode };
		yield {
			messages: [user],
			cache_control_mode,
			prompt_cache_options: { mode: "implicit", ttl: "30m" },
		};
	}
	yield { messages: [user], temperature: 0, max_tokens: 1, stop: "x" };
	yield { messages: [user], verbosity: "high", tools: TOOLS };
	for (const type of ["text", "json_object"]) {
		yield { messages: [user], response_format: { type } };
	}
	yield {
		messages: [user],
		response_format: {
			type: "json_schema",
			json_schema: { name: "n", schema: SCHEMA, strict: false },
		},
	};
	for (const reasoning_effort of EFFORTS) {
		for (const reasoning_max_tokens of [undefined, 777, 50]) {
			const asked = {
				messages: [user],
				reasoning_effort,
				reasoning_max_tokens,
			};
			yield asked;
			yield { ...asked, ...SAMPLED };
			yield { ...asked, tools: TOOLS, response_format: FORMAT };
			yield { ...asked, tools: TOOLS, messages: HISTORY };
		}
		for (const tool_choice of Object.values(CHOICES)) {
			for (const parallel_tool_calls of [undefined, true, false]) {
				yield {
					messages: [user],
					tools: TOOLS,
					tool_choice,
					parallel_tool_calls,
					reasoning_effort,
				};
			}
		}
	}
}

export async function describe(model, mapping) {
	const facts = await factsOf(model, mapping);
	if (!facts?.toolSchemas || !facts.formatSchemas || !facts.maxTokensName) {
		return undefined;
	}
	const { maxTokensName, ...rest } = facts;
	for (const request of checks()) {
		const expected = expectedBody(facts, request);
		const sent = await send(model, mapping, request).then(
			JSON.stringify,
			({ message }) => message,
		);
		if (sent !== expected) {
			if (process.env.EXPORT_DEBUG) {
				process.stderr.write(
					`${mapping.providerId}/${model.id}\n  sent     ${sent.slice(-600)}\n  expected ${expected.slice(-600)}\n`,
				);
			}
			return undefined;
		}
	}
	return {
		...rest,
		limitsCompletion: maxTokensName === "max_completion_tokens",
	};
}
