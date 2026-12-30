// Writes bodies-readings.json: what zod and the start of chat.ts make of bodies with every field and every
// kind of content part of the schema. Takes the accepted ones of refuse/schema.mjs and those below.
// Needs nothing running. `ALL=1` keeps every case instead of a selection that fits the repository.
import { readFileSync, writeFileSync } from "node:fs";

const { WT, GOLDEN_OUT, ALL } = process.env;
const load = (path) => import(`${WT}/apps/gateway/dist/${path}`);
const { completionsRequestSchema } = await load("chat/schemas/completions.js");
const { foldAssistantRefusals } = await load(
	"chat/tools/fold-assistant-refusals.js",
);
const { messageContentToString, encodeChatMessages } = await load(
	"chat/tools/tokenizer.js",
);
const { countInputImages } = await load("chat/tools/count-input-images.js");
const { messagesContainImages } = await load(
	"chat/tools/messages-contain-images.js",
);
const { getAudioFormatsFromMessages } = await load(
	"chat/tools/messages-contain-audio.js",
);
const { messagesContainDocuments } = await load(
	"chat/tools/messages-contain-documents.js",
);

const picture = (url, more = {}) => ({
	type: "image_url",
	image_url: { url, ...more },
});
const sound = (format) => ({
	type: "input_audio",
	input_audio: { format, data: "AAAA", extra: 1 },
});
const call = (name, id = "1") => ({
	id,
	type: "function",
	function: { name, arguments: "{}" },
});
const user = { role: "user", content: "hi" };
const messages = [
	[{ role: "user", content: [picture("a"), picture(""), picture("b")] }],
	[
		{ role: "user", content: [picture("a", { detail: "high" })] },
		{ role: "assistant", content: [picture("b")] },
		{
			role: "user",
			content: [{ type: "text", text: "Köln \u2028" }, picture("c")],
		},
	],
	[
		{ role: "user", content: [picture("a")] },
		{ role: "user", content: "none" },
	],
	[
		user,
		{ role: "assistant", content: null, tool_calls: [call("f")] },
		{ role: "tool", tool_call_id: "1", content: [picture("a")] },
	],
	[
		user,
		{ role: "assistant", content: null, tool_calls: [call("f")] },
		{ role: "tool", tool_call_id: "1", content: [picture("")] },
		{ role: "user", content: "and?" },
	],
	[
		{ role: "user", content: [sound("mp3"), sound("wav"), sound("mp3")] },
		{ role: "user", content: [sound("flac")] },
	],
	[
		{
			role: "user",
			content: [
				{
					type: "file",
					file: { file_id: "i", file_data: "", filename: "ä.pdf" },
				},
				{ type: "file", file: { file_data: "data:application/pdf;base64,AA" } },
			],
		},
	],
	[
		{
			role: "user",
			content: [
				{ ...picture("a"), prompt_cache_breakpoint: {} },
				{
					...sound("pcm"),
					prompt_cache_breakpoint: { mode: "explicit", x: 1 },
				},
				{
					prompt_cache_breakpoint: { mode: "explicit" },
					file: { file_id: "i" },
					type: "file",
				},
				{
					type: "text",
					text: "t",
					prompt_cache_breakpoint: {},
					cache_control: { type: "ephemeral" },
					extra_content: {},
				},
			],
		},
	],
	[
		user,
		{
			role: "assistant",
			content: "",
			anthropic_native_blocks: [
				{ id: 1, type: "server_tool_use", input: { b: 1, a: [null, 1e21] } },
			],
		},
		{ role: "assistant", content: "", anthropic_native_blocks: [] },
		{ role: "assistant", content: " ", reasoning: "lost" },
	],
	[
		user,
		{
			role: "tool",
			tool_call_id: "1",
			content: "x",
			tool_result_cache_control: { ttl: "1h", type: "ephemeral" },
			anthropic_native_blocks: [{ type: "tool_reference" }],
			name: "n",
		},
	],
	[user, { role: "function", name: "f", content: "x" }],
	[{ role: "user" }, { role: "system", content: null }],
	[{ role: "user", content: [] }, user],
	[{ role: "user", content: "x", tool_calls: [call("f")], tool_call_id: "2" }],
	[
		{ role: "tool", content: "x" },
		{ role: "assistant", content: "y", tool_call_id: "3" },
	],
	[{ role: "user", content: "x", refusal: "no" }],
	[{ role: "assistant", refusal: "no" }, user],
	[
		{ role: "assistant", content: [picture("a")], refusal: "no" },
		{ role: "user", content: [picture("b"), picture("c")] },
	],
	[],
];
const fields = [
	{ models: [" a ", "b\u00a0", "\ufeffc"], model: undefined },
	{ models: ["x", "@prompt/x@"] },
	{ model: "@prompt/x@1a" },
	{
		prompt: {
			variables: { b: 1.0, a: "x", c: false, "": -0 },
			label: "l",
			id: "p",
		},
	},
	{ prompt: { id: "p", version: 3 }, model: undefined, messages: undefined },
	{ model: "@prompt/x@2", messages: undefined },
	{ n: 128, service_tier: "flex" },
	{ n: 1, service_tier: "default" },
	{ n: null, service_tier: "priority" },
	{ free_models_only: true, no_reasoning: true, web_search: true },
	{
		prompt_cache_options: { ttl: "30m", other: 1 },
		reasoning: { mode: "standard" },
	},
	{ prompt_cache_options: {}, reasoning: { mode: "pro", effort: "max" } },
	{ reasoning_effort: "low", reasoning: { effort: "high" } },
	{ reasoning: { effort: "high" }, reasoning_effort: null },
	{ max_price: { output: 0 } },
	{ max_price: { output: 1e-7, input: 0.000001 } },
	{ sensitive_word_check: { x: 1, status: "DISABLE" } },
	{ image_config: {} },
	{
		image_config: {
			seed: 1.5,
			n: -0.0,
			output_compression: 80,
			svg: { reasoning: { effort: null }, model: "m", x: 1 },
			markup: { image_url: "u" },
			background: "transparent",
			complexity: "high",
			moderation: "low",
			image_quality: "max",
			image_size: "1K",
			aspect_ratio: "1:1",
		},
	},
	{
		image_config: {
			output_format: "gif",
			frame_duration_ms: 20,
			frame_count: 16,
			svg: null,
		},
	},
	{ image_config: { svg: { model: "m", reasoning: null } } },
	{ image_config: { svg: { model: "m", reasoning: {} } } },
	{ web_search_options: {} },
	{ web_search_options: { user_location: null } },
	{
		web_search_options: {
			user_location: {
				approximate: { timezone: "t", city: "c", x: 1 },
				type: "approximate",
			},
			search_context_size: "high",
		},
	},
	{ web_search_options: { user_location: {} } },
	{
		anthropic_safeguards: {
			betas: ["auto-mode-classifier-2026-01-01", "x"],
			safeguards: [{ b: [1], type: "t", a: {} }],
			x: 1,
		},
	},
	{ plugins: [] },
	{ plugins: [{ id: "response-healing", x: 1 }, { id: "response-healing" }] },
	{ tool_choice: "required" },
	{ tool_choice: { type: "web_search", x: 1 }, tools: [] },
	{ tool_choice: { type: "function", function: { name: "f" } } },
	{
		tools: [
			{ type: "web_search" },
			{ type: "function", function: { name: "f" } },
		],
		tool_choice: { type: "web_search" },
	},
	{
		tools: [
			{
				type: "web_search",
				external_web_access: false,
				blocked_domains: [],
				allowed_domains: ["a", "ü"],
				max_uses: 1.5,
				search_context_size: "low",
				user_location: { country: "DE", region: "r", x: 1 },
				cache_control: { type: "ephemeral" },
			},
		],
	},
	{
		tools: [
			{
				type: "tool_search",
				name: "n",
				tool_search_type: "tool_search_tool_bm25",
			},
			{
				type: "web_fetch",
				max_content_tokens: 5,
				citations: { enabled: false, x: 1 },
				blocked_domains: ["b"],
				allowed_domains: [],
				max_uses: 2,
				name: "n",
				web_fetch_type: "web_fetch_1",
			},
		],
	},
];

/** The parts of a request in one text, as `printed` in bodies_tests.blood writes them. */
function printed(data) {
	const list = foldAssistantRefusals(data.messages ?? []);
	const effort = data.reasoning?.effort ?? data.reasoning_effort;
	return JSON.stringify({
		model: data.model,
		messages: list,
		prompt: list
			.map((message) => messageContentToString(message.content))
			.join("\n"),
		tokens: encodeChatMessages(list),
		images: countInputImages(list),
		lastImages: countInputImages([
			list.findLast(({ role }) => role === "user") ?? {},
		]),
		hasImages: messagesContainImages(list),
		audio: getAudioFormatsFromMessages(list),
		hasDocuments: messagesContainDocuments(list),
		tools: data.tools,
		choice: data.tool_choice,
		effort,
		mode: data.reasoning?.mode,
		n: data.n,
		tier: data.service_tier,
		models: data.models ?? [],
		managed: data.prompt,
		cacheOptions: data.prompt_cache_options,
		mostInput: data.max_price?.input,
		mostOutput: data.max_price?.output,
		free: data.free_models_only,
		plain: data.no_reasoning,
		search: data.web_search,
		searchOptions: data.web_search_options,
		image: data.image_config,
		safeguards: data.anthropic_safeguards,
		words: data.sensitive_word_check,
		plugins: (data.plugins ?? []).map(({ id }) => id),
	});
}

const accepted = JSON.parse(
	readFileSync(`${GOLDEN_OUT}/refuse-validation.json`, "utf8"),
)
	.filter(({ issues }) => !issues)
	.map(({ body }) => body);
const own = [
	...messages.map((list) => ({ model: "m", messages: list })),
	...fields.map((extra) => ({ model: "m", messages: [user], ...extra })),
].map((body) => JSON.stringify(body));
const cases = [];
const shown = new Set();
for (const body of [...own, ...accepted]) {
	const value = JSON.parse(body);
	const { success, data, error } = completionsRequestSchema
		.partial({ model: true, messages: true })
		.safeParse(value);
	if (!success) {
		throw new Error(`${body}: ${error.message}`);
	}
	const reading = printed(data);
	if (!ALL && !own.includes(body) && shown.has(reading)) {
		continue;
	}
	shown.add(reading);
	cases.push({ body, reading });
}
const { TESTDATA = new URL("../../testdata", import.meta.url).pathname } =
	process.env;
const step = ALL ? 1 : 4;
writeFileSync(
	`${TESTDATA}/bodies-readings.json`,
	`${JSON.stringify(cases.filter((_, index) => index < own.length || index % step === 0))}\n`,
);
process.stdout.write(`${cases.length} bodies\n`);
process.exit(0);
