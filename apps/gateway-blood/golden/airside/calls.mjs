// What the compiled TypeScript makes of what an envelope asks for: which payloads it takes, what the calls cost, their headers, the
// frames of their streams and the fingerprint a probe is bound to.
import { writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

process.env.NODE_ENV = "production";
process.env.LOG_LEVEL = "fatal";
process.env.GATEWAY_API_KEY_HASH_SECRET = "golden";

const root = process.env.WT
	? pathToFileURL(`${process.env.WT}/`)
	: new URL("../../../../", import.meta.url);
registerHooks({
	load(url, context, next) {
		const loaded = next(url, context);
		return url.endsWith("/apps/gateway/dist/internal/airside-inference.js")
			? {
					...loaded,
					source: `${String(loaded.source)}\nexport { payloadSchema };\n`,
				}
			: loaded;
	},
});
const load = async (path) => await import(new URL(path, root).href);
const { payloadSchema } = await load(
	"apps/gateway/dist/internal/airside-inference.js",
);
const sse = await load(
	"apps/gateway/dist/chat/tools/extract-sse-event-data.js",
);
const actions = await load("packages/actions/dist/index.js");

let state = Number(process.env.GOLDEN_SEED ?? 7);
const random = (n) => {
	state = (state * 48271) % 2147483647;
	return state % n;
};
const pick = (list) => list[random(list.length)];
const maybe = (value, one = 2) => (random(one) === 0 ? value() : undefined);
const plain = (value) => JSON.parse(JSON.stringify(value));

// Costs -----------------------------------------------------------------------------------------

const PRICES = [
	...["0", "0.000001", "2.5e-6", "0.00000125", "3E-7", "1", "0.1", "1e-30"],
	...["0.0000033333333333333333333333333333", "123456789.123456789", "7e+2"],
];
const price = () => pick(PRICES);
const rates = () => ({
	inputPrice: price(),
	outputPrice: price(),
	cachedInputPrice: maybe(price),
});
const pricing = () => ({
	...rates(),
	requestPrice: maybe(price),
	inputAudioPrice: maybe(price),
	cachedInputAudioPrice: maybe(price),
	imageInputPrice: maybe(price),
	cachedImageInputPrice: maybe(price),
	imageInputTokensByResolution: maybe(() =>
		pick([{ default: 258 }, { "1K": 5 }, { default: 0, "2K": 3 }]),
	),
	cacheReadInputPrice: maybe(price),
	cacheWriteInputPrice: maybe(price),
	cacheWriteInputPrice1h: maybe(price),
	webSearchPrice: maybe(price),
	peakPricing: maybe(() => ({
		peak: rates(),
		offPeak: rates(),
		hoursUtc: pick([
			[],
			[[0, 24]],
			[
				[9, 17.5],
				[22, 24],
			],
			[[6.5, 7]],
		]),
		offPeakDaysUtc: maybe(() => pick([[], [0, 6], [2], [0, 1, 2, 3, 4, 5, 6]])),
	})),
	pricingTiers: maybe(() =>
		pick([1, 2, 3, 0]) === 0
			? []
			: [100, 5_000, 1e9].slice(random(3)).map((upToTokens, at) => ({
					...{ name: `tier-${at}`, upToTokens, ...rates() },
					cacheReadInputPrice: maybe(price, 4),
					cacheWriteInputPrice: maybe(price, 4),
					cacheWriteInputPrice1h: maybe(price, 4),
					peakPricing: maybe(() => ({ peak: rates(), offPeak: rates() }), 3),
				})),
	),
});
const count = () =>
	pick([
		0,
		1,
		7,
		99,
		100,
		101,
		4_096,
		123_457,
		9_007_199_254_740_991,
		random(9_000),
	]);
const costs = [];
const RealDate = Date;
for (let i = 0; i < 400; i++) {
	const given = plain(pricing());
	const now = 1_700_000_000_000 + random(700) * 1_800_000;
	globalThis.Date = class extends RealDate {
		constructor(...args) {
			super(...(args.length ? args : [now]));
		}
	};
	const n = {
		...{ input: count(), output: count(), cached: pick([null, count()]) },
		written: pick([null, count()]),
		written1h: pick([null, count()]),
		audio: pick([null, null, count()]),
		cachedAudio: pick([null, null, count()]),
		...{ pictures: pick([0, 0, 1, 3]), searches: pick([0, 0, 2]) },
		...{ caches: random(2) === 0, rejected: random(6) === 0 },
	};
	const discount = pick([
		...[{ discount: "0" }, { discount: "0" }, { discount: "0.3" }],
		...[
			{ discount: "0.125", excludedCostTypes: ["web_search"] },
			{ discount: "1" },
		],
	]);
	const c = await actions.calculateCosts(
		...[
			"some-model",
			"acme",
			null,
			n.input,
			n.output,
			n.cached,
			undefined,
			5,
			0,
		],
		...[undefined, n.pictures, n.searches, "org", undefined, 12, null],
		{
			customPricing: {
				...given,
				providerId: "acme",
				externalId: "x",
				streaming: true,
			},
			...{ cacheWriteTokens: n.written, cacheWrite1hTokens: n.written1h },
			...{ audioInputTokens: n.audio, cachedAudioInputTokens: n.cachedAudio },
			...{ explicitCacheUsed: n.caches, allowOutputEstimate: false },
			...{ rejectionWithoutUsage: n.rejected, effectiveDiscount: discount },
		},
	);
	costs.push([
		...[given, n, discount.discount, "excludedCostTypes" in discount, now],
		[
			...[c.inputCost, c.outputCost, c.cachedInputCost, c.cacheWriteInputCost],
			...[c.requestCost, c.webSearchCost, c.audioInputCost, c.imageInputCost],
			...[c.totalCost, c.imageInputTokens, c.discount ?? null],
			c.pricingTier ?? null,
		],
	]);
}
globalThis.Date = RealDate;

// Payloads --------------------------------------------------------------------------------------

const good = {
	...{ runId: "run", providerKeyId: "key", endpoint: "https://a.example/v1" },
	target: {
		...{ providerId: "acme", modelName: "m", externalId: "x", streaming: true },
		...{ reasoning: false, vision: true, region: null },
	},
	pricing: { inputPrice: "0.1", outputPrice: "1e-6" },
	headers: { Authorization: "Bearer k" },
	body: "{}",
};
const CHANGES = {
	runId: ["", "r".repeat(200), "r".repeat(201), 5],
	providerKeyId: ["", null, undefined],
	proofMappingId: ["", "map"],
	responseFormat: [
		"openai-chat-completions",
		"airside-proof-token-ids",
		"other",
		null,
	],
	endpoint: [
		"",
		"a.example",
		"http://127.0.0.1:1/x",
		"ftp://a",
		"https://",
		" https://a.example/ ",
		"mailto:a",
		"javascript:1",
	],
	headers: [{}, { a: 1 }, null, [], { a: "" }],
	body: ["", 5, "x"],
	target: [null, {}, []],
	pricing: [null, {}],
	extra: [1],
};
const TARGET = {
	providerId: ["", 5],
	credentialFingerprint: ["", null, "f"],
	apiFormat: [
		"openai-responses",
		"anthropic-messages",
		"google-vertex",
		"provider-native",
		"openai-chat-completions",
		"x",
		null,
	],
	region: ["", "eu", 5],
	decisions: [true, null, "true"],
	streaming: [undefined, 1],
	reasoning: [undefined, true],
	other: [{ a: 1 }],
};
const PRICING = {
	inputPrice: [
		"",
		"01",
		"-1",
		"1.",
		".5",
		"1e400",
		"1e-400",
		"0x1",
		"1 ",
		1,
		"1E+2",
		"00",
	],
	cachedInputPrice: [null, undefined, "0"],
	imageInputTokensByResolution: [
		{ default: 1 },
		{ default: 1.5 },
		{ default: -1 },
		{},
	],
	peakPricing: [
		{
			peak: { inputPrice: "1", outputPrice: "1" },
			offPeak: { inputPrice: "1", outputPrice: "1" },
			hoursUtc: [[0, 24]],
		},
		{
			peak: { inputPrice: "1", outputPrice: "1" },
			offPeak: { inputPrice: "1", outputPrice: "1" },
			hoursUtc: [[0, 25]],
		},
		{
			peak: { inputPrice: "1", outputPrice: "1" },
			offPeak: { inputPrice: "1", outputPrice: "1" },
			hoursUtc: [[1]],
			offPeakDaysUtc: [7],
		},
		{ peak: {}, offPeak: {}, hoursUtc: [] },
	],
	pricingTiers: [
		[],
		[{ name: "a", upToTokens: 1, inputPrice: "1", outputPrice: "1" }],
		[{ name: "a", upToTokens: -1, inputPrice: "1", outputPrice: "1" }],
		[{}],
	],
};
const payloads = [];
const judge = (value) => {
	const sent = plain(value ?? null);
	const read = payloadSchema.safeParse(structuredClone(sent));
	const target = read.data?.target;
	payloads.push([
		sent,
		read.success
			? [
					target.providerId,
					target.region ?? null,
					actions.getProviderApiTransport(target.providerId, target.apiFormat),
					Object.entries(read.data.headers),
					read.data.pricing,
				]
			: null,
	]);
};
judge(good);
judge(null);
judge([]);
for (const [key, values] of Object.entries(CHANGES)) {
	values.forEach((value) => judge({ ...good, [key]: value }));
}
for (const [key, values] of Object.entries(TARGET)) {
	values.forEach((value) =>
		judge({ ...good, target: { ...good.target, [key]: value } }),
	);
}
for (const [key, values] of Object.entries(PRICING)) {
	values.forEach((value) =>
		judge({ ...good, pricing: { ...good.pricing, [key]: value } }),
	);
}

// Headers ---------------------------------------------------------------------------------------

const REMOVED = [
	"host",
	"connection",
	"content-length",
	"transfer-encoding",
	"cookie",
	"forwarded",
	"x-forwarded-for",
];
const headers = [
	...[
		{},
		{ Authorization: "Bearer k", "content-type": "application/json" },
		{ a: " x\t" },
		{ a: "x\ny" },
		{ a: " x\ny " },
	],
	...[
		{ "a b": "x" },
		{ "": "x" },
		{ a: "\u03bb" },
		{ "\u03bb": "x" },
		{ a: "yy\u{1f6f9}" },
		{ a: "\ud83d" },
		{ a: "\u00e9" },
		{ "x-\u00fc": "1" },
	],
	...[
		{
			A: "1",
			a: "2",
			Cookie: "c",
			HOST: "h",
			Forwarded: "f",
			"X-Forwarded-For": "1.1.1.1",
		},
		{ a: "\u0000" },
		{ a: "\u0001" },
		{ a: "x\r\n" },
	],
	...[
		{ b: "1", c: "x\ny", d: "\u03bb" },
		{
			Connection: "x",
			"Content-Length": "5",
			"Transfer-Encoding": "chunked",
			b: "",
		},
		{ "content-type": "" },
	],
].map((given) => {
	let made;
	try {
		const all = new Headers(given);
		REMOVED.forEach((name) => all.delete(name));
		if (!all.has("content-type")) {
			all.set("content-type", "text/plain;charset=UTF-8");
		}
		made = [...all];
	} catch (error) {
		made = error.message;
	}
	return [Object.entries(given), made];
});

// Streams ---------------------------------------------------------------------------------------

/** The loop of the handler, up to what it does with a frame. */
function framesOf(chunks) {
	const decoder = new TextDecoder();
	const normalize = sse.createSseLineNormalizer();
	const found = [];
	let buffer = "";
	for (const chunk of chunks) {
		buffer += normalize(decoder.decode(chunk, { stream: true }));
		let boundary = buffer.indexOf("\n\n");
		while (boundary !== -1) {
			found.push(buffer.slice(0, boundary));
			buffer = buffer.slice(boundary + 2);
			boundary = buffer.indexOf("\n\n");
		}
	}
	buffer += decoder.decode();
	return buffer.trim() ? [...found, buffer] : found;
}
const frames = [
	...[
		"data: 1\n\ndata: 2\n\n",
		"data: 1\r\n\r\ndata:2\r\rdata: \u{1f6f9}\u00e9",
		"\ufeffdata: x\n\n\ufeff\n\n",
		"event: a\ndata: {\ndata:  }\n\n: ping\n\n\n\nx",
	],
	...[
		"data:\n\n",
		"\r\n\r\n\r\n",
		"data: [DONE]\r\r\n\n",
		" data: 1\n\ndata",
		"data:  a \ndata\ndata: b \t\n\n  \n",
		"event: \u2028\ndata: \u00a0x\u00a0",
	],
].flatMap((text) => {
	const bytes = Buffer.concat([
		Buffer.from(text),
		Buffer.from(text.length % 3 ? [] : [0xf0, 0x9f]),
	]);
	return [1, 2, 3, 1_000].map((size) => {
		const chunks = [];
		for (let at = 0; at < bytes.length; at += size) {
			chunks.push(bytes.subarray(at, at + size));
		}
		const found = framesOf(chunks);
		return [bytes.toString("hex"), size, found, found.map(sse.sseFrameData)];
	});
});

// The fingerprint of a deployment ---------------------------------------------------------------

const fingerprints = [
	[
		{
			id: "k",
			provider: "acme",
			tokenCiphertext: "c",
			config: null,
			region: null,
			variant: "default",
			allowedModels: null,
			options: null,
			baseUrl: null,
		},
		null,
	],
	[
		{
			id: "k\u{1f6f9}",
			provider: "acme",
			tokenCiphertext: "c",
			config: { b: "1", a: "\u2028", 2: "x" },
			region: "eu",
			variant: "plans",
			allowedModels: ["m", "n"],
			options: {},
			baseUrl: "https://k",
		},
		undefined,
	],
	[
		{
			id: "k",
			provider: "acme",
			tokenCiphertext: "c",
			config: {},
			region: "",
			variant: "default",
			allowedModels: [],
			options: { x: { y: [1.5, true] } },
			baseUrl: "https://k",
		},
		"https://c",
	],
].map(([key, base]) => [
	key,
	base ?? null,
	actions.providerVerificationCredentialFingerprint(key, base),
]);

writeFileSync(
	`${process.env.TESTDATA}/airside-calls.json`,
	`${JSON.stringify({ costs, payloads, headers, frames, fingerprints })}\n`,
);
process.exit(0);
