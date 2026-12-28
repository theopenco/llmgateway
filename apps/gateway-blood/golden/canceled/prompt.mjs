// What the prompt of a canceled request is estimated at, and what a finished one leaves in Redis for that:
// canceled-prompt.json. Redis is played by a list of answers, so nothing has to run.
// Usage: WT=<worktree with the built TypeScript> TESTDATA=<folder> node prompt.mjs
// GOLDEN_SEED and GOLDEN_SCALE make others and more.
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";

const { WT, TESTDATA } = process.env;
const SECRET = "golden-secret";
process.env.GATEWAY_API_KEY_HASH_SECRET = SECRET;
const { redisClient } = await import(`${WT}/packages/cache/dist/index.js`);
const { estimateCanceledPromptUsage, rememberPromptUsage } = await import(
	`${WT}/apps/gateway/dist/chat/tools/canceled-prompt-usage.js`
);
const { estimateChatMessageTokens } = await import(
	`${WT}/packages/shared/dist/index.js`
);
const { hasPublishedTokenizer } = await import(
	`${WT}/apps/gateway/dist/chat/tools/count-prompt-tokens.js`
);
const { supportsOpenAIExplicitPromptCache } = await import(
	`${WT}/packages/models/dist/index.js`
);

redisClient.disconnect();
Object.defineProperty(redisClient, "status", {
	get: () => "ready",
	set: () => {},
});
let asked;
let kept;
/** By the place among the keys, or none when Redis fails. */
let answers = [];
redisClient.pipeline = () => {
	const pipeline = {
		mget: (keys) => {
			asked = keys;
			return {
				exec: async () =>
					answers && [[null, keys.map((_, i) => answers[i] ?? null)]],
			};
		},
		exec: async () => [[null, "OK"]],
	};
	for (const name of ["set", "expire"]) {
		pipeline[name] = (...args) => kept.push([name, ...args.map(String)]);
	}
	return pipeline;
};

let state = Number(process.env.GOLDEN_SEED ?? 11);
const below = (n) => {
	state = (state * 48271) % 2147483647;
	return state % n;
};
const pick = (list) => list[below(list.length)];
const maybe = (n, make) => (below(n) === 0 ? make() : undefined);

// Texts too long for a file. The test makes the same ones.
const LETTERS =
	"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const letters = (length) =>
	Array.from({ length }, (_, i) => LETTERS[(i * i * 7 + i) % 64]);
const MAKE = {
	B: (n) => letters(n).join(""),
	T: (n) => "Lorem ipsum dolor. ".repeat(n),
	C: (n) => "人人生而自由，在尊严和权利上一律平等。".repeat(n),
	V: (n) => "Mọi người đều sinh ra tự do. ".normalize("NFD").repeat(n),
	J: (n) => "{id: 12345, ok: true, items: [null, -1.5e3]} ".repeat(n),
	D: (n) => "-".repeat(n),
	W: (n) =>
		letters(n)
			.map((c, i) => (i % 1777 === 1776 ? "😀" : i % 1000 === 999 ? "é" : c))
			.join(""),
	// A JPEG of 640 by 480 behind so many bytes about it.
	P: (n) =>
		Buffer.concat([
			Buffer.from([0xff, 0xd8]),
			...Array.from({ length: Math.ceil(n / 60_000) }, (_, i) => {
				const size = Math.min(60_000, n - i * 60_000);
				return Buffer.from([
					...[0xff, 0xe1, (size + 2) >> 8, (size + 2) & 255],
					...new Uint8Array(size),
				]);
			}),
			Buffer.from("ffc000110801e0028003", "hex"),
		]).toString("base64"),
};
const made = new Map();
const grown = (json) =>
	json.replace(/~([BTWCVJDP])(\d+)~/g, (token, kind, n) => {
		made.set(token, made.get(token) ?? MAKE[kind](Number(n)));
		return made.get(token);
	});

const long = (n) => (n < 5 ? MAKE.T(n) : `~T${n}~`);
const base64 = (n) => `~B${n}~`;
const MARKS = [
	{ type: "ephemeral" },
	{ type: "ephemeral", ttl: "1h" },
	{ type: "ephemeral", ttl: "5m" },
	{ type: "other" },
];
const text = () =>
	pick([
		"",
		"Hello",
		"ünï 😀",
		"\ud83d half",
		"tail \ude00",
		// In Blood these stand in for halves of others.
		"\u{10d800} private",
		"\u{10dfff}\ud83d",
		long(1),
		long(14),
		`${long(13)}é`,
		long(60),
		long(300),
		long(900),
		`~C${1 + below(300)}~`,
		`~V${1 + below(300)}~`,
		`~J${1 + below(300)}~`,
		`~D${1 + below(9000)}~`,
		`data:image/png;base64,${base64(300)}`,
		`data:text/plain;charset=utf-8;name=é;base64,${base64(260)}`,
		`data:a/b;;base64,${base64(260)}`,
		`data:a/b;1;2;3;4;5;base64,${base64(260)}`,
		`data:a/b;1;2;3;4;5;6;base64,${base64(260)}`,
		`data:a/b;${"p".repeat(101)};base64,${base64(260)}`,
		"data:image/png;base64,~B300000~",
		"~B300000~",
		"data:image/png;base64,~W280000~",
	]);
/** All that the size of a picture is read from. */
function png(width, height) {
	const bytes = Buffer.alloc(33);
	bytes.write("89504e470d0a1a0a0000000d49484452", "hex");
	bytes.writeUInt32BE(width, 16);
	bytes.writeUInt32BE(height, 20);
	return bytes.toString("base64");
}
const SIZES = [
	...[1024, 64, 1, 512, 1568, 1569, 100_000].map((edge) => [edge, edge]),
	...[
		[31, 33],
		[3000, 2000],
		[4032, 3024],
		[9000, 10],
		[0, 5],
		[4294967295, 4294967295],
	],
];
const picture = () => ({
	type: "image_url",
	image_url: {
		url: pick([
			() => `data:image/png;base64,${png(...pick(SIZES))}`,
			() => `data:image/png;base64,${png(...pick(SIZES))}`,
			() => `data:image/png;base64,${png(...pick(SIZES))}`,
			() => `data:${"é".repeat(300)};base64,${png(1000, 1000)}`,
			() => `data:${"é".repeat(301)};base64,${png(1000, 1000)}`,
			() => `data:;base64,${png(1000, 1000)}`,
			() => `data:image/png,${png(1000, 1000)}`,
			() => `data:image/png;base64,é ${png(1000, 1000)}`,
			() => `data:image/png;base64,${png(1000, 1000).slice(0, 40)}`,
			() => `DATA:image/png;base64,${png(1000, 1000)}`,
			() =>
				`data:image/jpeg;base64,~P${pick([0, 9, 70_000, 196_580, 196_620])}~`,
			() => "https://example.com/a.png",
		])(),
		detail: maybe(3, () => pick(["low", "high", "auto"])),
	},
});
const part = () =>
	pick([
		picture,
		picture,
		() => ({
			type: "text",
			text: text(),
			cache_control: maybe(3, () => pick(MARKS)),
		}),
		() => ({ type: "text", text: text() }),
		() => ({
			type: "image_url",
			image_url: {
				url: `data:image/png;base64,${pick([base64(100), base64(400), "~B300000~"])}`,
			},
		}),
		() => ({
			type: "image_url",
			image_url: { url: "https://example.com/a.png" },
		}),
		() => ({
			type: "input_audio",
			input_audio: { data: pick([base64(200), base64(900)]), format: "wav" },
			cache_control: maybe(2, () => pick([...MARKS, long(60)])),
		}),
		() => ({
			type: "file",
			file: { file_data: base64(500), 2: "b", 1: long(20) },
		}),
	])();
const call = (i) => ({
	id: `call_${i}`,
	type: "function",
	function: {
		name: "look_up",
		arguments: pick(["{}", '{"q":"é"}', '{"q":"\u{10d800}"}', long(30)]),
	},
});
function message(i) {
	// Conversations begin with their instructions.
	const role = pick(
		i < 2 && below(3) > 0
			? ["system", "developer"]
			: ["user", "assistant", "tool", "system"],
	);
	const content = pick([
		text,
		text,
		() => Array.from({ length: below(5) }, part),
		() => null,
	])();
	return {
		role,
		content,
		name: maybe(5, () => pick(["Ann", "\u{10d800}\ud83d"])),
		tool_calls:
			role === "assistant" ? maybe(2, () => [call(i), call(i + 1)]) : undefined,
		tool_call_id: role === "tool" ? `call_${i}` : undefined,
		tool_result_cache_control: maybe(6, () => pick(MARKS)),
		reasoning: maybe(6, () => long(20)),
	};
}
const TOOL = {
	type: "function",
	function: {
		name: "look_up",
		description: long(3),
		parameters: { type: "object", properties: { q: { type: "string" } } },
	},
};
const RICH_TOOL = {
	type: "function",
	function: {
		name: "schreibe_größe",
		description: long(200),
		parameters: {
			type: "object",
			properties: {
				name: { type: "string", description: "数字" },
				7: { enum: ["a", 1, null, { b: 2 }] },
				description: { type: "array", items: { description: "inner" } },
				cache_control: { type: "string" },
				prompt_cache_breakpoint: { cache_control: 1 },
			},
		},
	},
};
const FORMATS = [
	...[undefined, undefined, { type: "text" }, { type: "json_object" }],
	{
		type: "json_schema",
		json_schema: {
			name: "a",
			schema: { type: "object", maximum: 1e21, minimum: 0.1 },
		},
	},
];
const SEARCHES = [
	...[undefined, undefined, undefined, { type: "web_search", forced: true }],
	{
		type: "web_search",
		user_location: { city: "Köln" },
		max_uses: 2,
		allowed_domains: ["a.com"],
		forced: false,
	},
];
const point = () => ({
	cachePoint: {
		type: pick(["default", "other"]),
		ttl: pick([undefined, "1h"]),
	},
});
const breakpoint = () => ({
	prompt_cache_breakpoint: { mode: "explicit", ttl: pick([undefined, "1h"]) },
});
const block = () =>
	pick([
		() => ({ type: "text", text: long(1 + below(200)) }),
		() => ({
			type: "text",
			text: long(1 + below(200)),
			cache_control: pick(MARKS),
		}),
		() => ({
			type: "image",
			source: { type: "base64", data: base64(pick([190, 199, 200, 900])) },
		}),
		() => ({ image: { source: { bytes: base64(900) } } }),
		() => ({
			type: "input_image",
			image_url: `data:image/png;base64,${base64(400)}`,
		}),
		() => ({
			type: "tool_result",
			content: [
				{ type: "text", text: "é", cache_control: pick(MARKS) },
				{ type: "text", text: long(5) },
			],
		}),
		() => ({ text: long(20) }),
		() => ({
			type: "tool_use",
			name: "look_up",
			input: pick([
				{ q: long(20), data: base64(300) },
				["é", { input: 1 }],
				long(30),
				{},
			]),
		}),
		() => ({
			type: "function_call_output",
			output: pick([
				long(30),
				[
					{ type: "input_text", text: long(3), ...breakpoint() },
					{ type: "input_text", text: 'ü\n"'.repeat(90) },
				],
				[
					{
						type: "input_image",
						image_url: `data:image/png;base64,${base64(400)}`,
					},
				],
			]),
		}),
		() => ({
			type: "text",
			content: null,
			output: [
				{ type: "text", text: "\ud83d".repeat(17), cache_control: pick(MARKS) },
				{ 3: "~D270~", b: `\\${long(16)}`, 1: { input: { z: 1, 0: "é" } } },
			],
		}),
		point,
		breakpoint,
	])();
const blocks = () => Array.from({ length: 1 + below(4) }, block);
const turns = () =>
	Array.from({ length: 1 + below(4) }, () => ({
		role: "user",
		content: pick([blocks, blocks, () => long(below(100))])(),
		tool_calls: maybe(4, () => [call(1)]),
		cache_control: maybe(6, () => pick(MARKS)),
	}));
const body = () => ({
	model: "m",
	prompt_cache_options: maybe(2, () => ({
		mode: pick(["explicit", "implicit"]),
	})),
	tools: maybe(2, () => [
		pick([TOOL, { ...TOOL, cache_control: pick(MARKS) }]),
	]),
	toolConfig: maybe(4, () => ({ tools: [point()] })),
	system: pick([undefined, long(9), [block()], blocks()]),
	instructions: maybe(4, () => long(4)),
	messages: pick([turns(), turns(), turns(), undefined, null]),
	input: maybe(3, turns),
});
const caches = [
	{
		cacheWriteInputPrice: "0.1",
		cachedInputPrice: "0.1",
		minCacheableTokens: 512,
	},
	{ cacheWriteInputPrice: "0.1", cachedInputPrice: "0" },
	{
		cacheWriteInputPrice: "0.1",
		cachedInputPrice: "0.1",
		imageInputPrice: "0.1",
	},
	{ cachedInputPrice: "0.1" },
	{ cachedInputPrice: "0.0", minCacheableTokens: 40 },
	{ cachedInputPrice: "0.1", minCacheableTokens: 4096 },
	{},
	undefined,
];

const sha = (value) => createHash("sha256").update(value).digest("hex");
const cases = [];
for (let n = 0; n < 280 * Number(process.env.GOLDEN_SCALE ?? 1); n++) {
	const count = n % 120 === 7 ? 70 : n % 50 === 3 ? 0 : 1 + below(5);
	const small = JSON.stringify(
		Array.from({ length: count }, (_, i) =>
			count === 70 ? { role: "user", content: `${i}` } : message(i),
		),
	);
	// Big texts are slow to hash, and few cases are enough for them.
	const messages = n % 9 === 0 ? small : small.replace(/~[BW]\d{6}~/g, "short");
	const tools = pick([
		undefined,
		undefined,
		[],
		[TOOL],
		[{ ...TOOL, cache_control: MARKS[0] }],
		[RICH_TOOL, TOOL],
		[{ ...RICH_TOOL, cache_control: MARKS[0] }],
	]);
	const responseFormat = pick(FORMATS);
	const webSearchTool = pick(SEARCHES);
	const model = pick([
		"gpt-6-sol",
		"other-model",
		"gpt-5",
		"claude-sonnet-4-6",
	]);
	// Every other one can write to a cache.
	const writes = n % 2 === 1;
	const mapping = writes ? pick(caches.slice(0, 3)) : pick(caches);
	const scope = {
		organizationId: "org_1",
		providerKeyId: maybe(3, () => "key_1"),
		sessionId: maybe(2, () => 'ses "é"'),
		provider: "p",
		transport: pick(
			writes
				? ["anthropic", "aws-bedrock"]
				: ["anthropic", "aws-bedrock", "alibaba", "openai"],
		),
		region: maybe(2, () => "eu"),
		model,
		mapping,
	};
	const marked = below(2) === 0;
	const searches = below(4) === 0;
	const written = JSON.stringify(
		pick([body, body, body, () => undefined, () => "text"])(),
	);
	const sent = written && JSON.parse(grown(written));
	const noise = (length) =>
		Array.from({ length }, () => pick([null, "x", "12:", "1:2:3", "1::1"]));
	const earlier = () => [
		...noise(below(count || 1)),
		pick([
			...["1500:1400", "40:0", "9000:9000", "2000:0", "100000:512"],
			...["1500:1400:1", "2000:0:1", "12:1"],
		]),
	];
	answers = pick([
		() => [],
		earlier,
		earlier,
		// The instructions are asked for last.
		() => [...noise(Math.min(count, 65)), "0:0"],
		() => null,
	])();
	const prompt = {
		messages: JSON.parse(grown(messages)),
		tools,
		responseFormat,
		webSearchTool,
	};
	asked = [];
	kept = [];
	const estimate = await estimateCanceledPromptUsage(
		scope,
		prompt,
		sent,
		marked,
		searches,
	);
	const out = [
		estimate.promptTokens,
		estimate.cachedTokens,
		estimate.cacheWriteTokens,
		estimate.cacheWrite1hTokens,
		estimate.fromEarlierTurn,
		kept,
	];
	const counts = pick([
		[1200, 0, 0, 0],
		[5000, 4000, 900, 900],
		[5000, 4000, 900, 100],
		[70, 10, 0, 0],
		[1024, 2000, 10, 0],
	]);
	const searched = below(4) === 0;
	kept = [];
	rememberPromptUsage(
		scope,
		prompt,
		{
			promptTokens: counts[0],
			cachedTokens: counts[1],
			cacheWriteTokens: counts[2],
			cacheWrite1hTokens: counts[3],
		},
		searched,
		marked,
	);
	while (count > 0 && kept.length === 0) {
		await new Promise((resolve) => setImmediate(resolve));
	}
	cases.push({
		messages,
		tools: tools && JSON.stringify(tools),
		format: responseFormat && JSON.stringify(responseFormat),
		search:
			webSearchTool && JSON.stringify({ ...webSearchTool, forced: undefined }),
		key: scope.providerKeyId,
		session: scope.sessionId,
		region: scope.region,
		model,
		keepsMore: supportsOpenAIExplicitPromptCache(model),
		tokenizer: hasPublishedTokenizer(model)
			? "published"
			: model.startsWith("claude")
				? "dense"
				: "other",
		caching: {
			writePriced: mapping?.cacheWriteInputPrice !== undefined,
			readPriced: mapping?.cachedInputPrice !== undefined,
			readFree: Number(mapping?.cachedInputPrice) === 0,
			least: mapping?.minCacheableTokens,
			keepsMarked: ["anthropic", "aws-bedrock"].includes(scope.transport),
			keepsMarkedIfAny: scope.transport === "alibaba",
			pricesPictures: mapping?.imageInputPrice !== undefined,
		},
		marked,
		searches,
		perPicture: estimateChatMessageTokens(
			[{ content: [{ type: "image_url", image_url: { url: "" } }] }],
			model,
		),
		body: written ?? "",
		replies: answers,
		asks: sha(asked.join("\n")),
		out,
		counts,
		searched,
		kept,
	});
}
writeFileSync(`${TESTDATA}/canceled-prompt.json`, `${JSON.stringify(cases)}\n`);
process.stdout.write(`${cases.length} cases\n`);
process.exit(0);
