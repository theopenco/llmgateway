// decisions/* and systemone/*: POST /v1/decisions and /v1/systemone with every provider, pictures from everywhere, listings of
// carriers, who pays, and every way they can end.
import { dropBeforeHeaders, reply, silence } from "../lib/answers.mjs";
import { casesWith } from "../lib/cases.mjs";
import { carrier, managed } from "../lib/listings.mjs";
import { upsert } from "../lib/seed.mjs";
import { sleep } from "../lib/stack.mjs";
import { DOORS } from "./audio.mjs";
import { setting } from "./safety.mjs";

const JEV = "jev-1.14.0";
const LUNA = "gpt-6-luna-decisions";
const { call } = casesWith({ model: JEV, env: "all" });

const QUESTIONS = [
	{ type: "predicate", name: "urgent", instructions: "Is it urgent?" },
	{
		type: "choice",
		instructions: "Which team?",
		choices: [
			{ value: "billing", description: "Money" },
			{ value: true },
			{ value: "Zoë \u{1f600}" },
		],
	},
	{
		type: "score",
		name: "7",
		instructions: "How bad?",
		levels: [{ label: "fine" }, { label: "bad", description: "Very" }],
	},
];
const ONE = QUESTIONS.slice(0, 1);

function decide(name, body, options = {}) {
	call(`decisions/${name}`, {
		path: "/v1/decisions",
		body:
			typeof body === "string"
				? body
				: {
						model: JEV,
						input: "Zoë was charged twice \u{1f600}",
						questions: QUESTIONS,
						...body,
					},
		...options,
	});
}
function systemOne(name, body, options = {}) {
	call(`systemone/${name}`, {
		path: "/v1/systemone",
		body:
			typeof body === "string"
				? body
				: {
						model: JEV,
						state: { from: "Zoë", text: "Twice!", 3: [1, null] },
						questions: {
							urgent: { type: "noul", instructions: "Is it urgent?" },
							7: {
								type: "score",
								instructions: "How bad?",
								criteria: ["fine", "bad"],
							},
						},
						...body,
					},
		...options,
	});
}

// What providers say ----------------------------------------------------------------------------

const HEADERS = { "x-request-id": "req_parity1" };
const says = (body, more = {}) =>
	reply(body, { ...more, headers: { ...HEADERS, ...more.headers } });
const keyed = (first, second, third) => ({
	[first]: { type: "noul", noul: 0.97, confidence: 0.94 },
	[second]: {
		type: "choice",
		choice: "billing",
		probabilities: { billing: 0.75, true: 0.2, c0: 0.75, c1: 0.2 },
		confidence: 0.5,
	},
	[third]: {
		type: "score",
		score: 0.3,
		probabilities: { 0: 0.7, 1: 0.3 },
		confidence: 0.1,
		legend: { 0: "fine", 1: "bad: Very" },
	},
});
const answers = keyed("urgent", "question_2", "7");
const usage = { input_tokens: 1200, output_tokens: 30 };
const ofJev = (more = {}) => says({ model: "jev", answers, usage, ...more });
const ofClef = (more = {}) =>
	says({ result: { answers, usage }, success: true, errors: [], ...more });
const ofGemini = (more = {}) =>
	says({
		answers: keyed("q0", "q1", "q2"),
		usage: {
			total_input_tokens: 900,
			total_output_tokens: 20,
			total_thought_tokens: 5,
			total_tokens: 925,
		},
		...more,
	});
const ofLuna = (more = {}) =>
	says({
		id: "dec_1",
		model: "gpt-6-luna-2026",
		answers: [{ type: "predicate", name: "urgent", probability: 0.97 }],
		usage: {
			input_tokens: 1200,
			output_tokens: 30,
			total_tokens: 1230,
			input_tokens_details: { cached_tokens: 1000, cache_write_tokens: 100 },
		},
		...more,
	});
const wrong = (status, error, headers = {}) =>
	reply(error, { status, headers: { ...HEADERS, ...headers } });

// Refused before anybody is asked ---------------------------------------------------------------

const refused = (name, body, expect = 400, more = {}) =>
	decide(`refused/${name}`, body, {
		expect,
		upstream: silence(),
		coldOnly: true,
		...more,
	});
refused("no-input", { input: undefined });
refused("wrong-types", { input: 5, questions: [{ type: "box" }] });
refused("not-an-object", "[1]");
refused("no-json", "{");
refused("empty", "");
refused("content-type", {}, 415, { headers: { "Content-Type": "text/plain" } });
refused("no-such-model", { model: "decider-9" });
refused("half-a-character", { model: "decider-\ud83d" });
refused("chat-model", { model: "gpt-4o-mini" });
refused("other-provider", { model: `groq/${JEV}` });
refused("no-key", {}, 401, { headers: { Authorization: null } });
refused("unknown-key", {}, 401, {
	headers: { Authorization: "Bearer nobody" },
});
refused("source", {}, 400, { headers: { "x-source": "not a source!" } });
refused("twice-the-name", { questions: [...ONE, ...ONE] });
refused("too-many-levels", {
	questions: [
		{
			type: "score",
			instructions: "?",
			levels: Array.from({ length: 11 }, (_, index) => ({ label: `${index}` })),
		},
	],
});
refused("same-choice", {
	questions: [
		{
			type: "choice",
			instructions: "?",
			choices: [{ value: "true" }, { value: true }],
		},
	],
});
const system = (name, body, expect = 400, more = {}) =>
	systemOne(`refused/${name}`, body, {
		expect,
		upstream: silence(),
		coldOnly: true,
		...more,
	});
system("no-state", { state: undefined });
system("no-questions", { questions: {} });
system("one-option", {
	questions: {
		a: { type: "choice", instructions: "?", criteria: { b: null } },
	},
});
system("no-json", "{");
system("other-model", { model: LUNA });
system("chat-model", { model: "gpt-4o-mini" });
system("no-key", {}, 401, { headers: { Authorization: null } });
system("empty-picture-without-key", { state: { type: "image_url" } }, 400, {
	headers: { Authorization: null },
});
system("box-without-picture", {
	questions: { a: { type: "box", instructions: "?" } },
});
system("box-of-old-model", {
	model: "jev-1.13.0",
	questions: { a: { type: "box", instructions: "?" } },
});

// Every provider --------------------------------------------------------------------------------

const PROVIDERS = {
	typesafe: [JEV, ofJev()],
	"typesafe-alias": ["typesafe/jev-latest", ofJev()],
	openai: [LUNA, ofLuna()],
	azure: [`azure/${LUNA}`, ofLuna()],
	"azure-system-one": ["microsoft-decision-1.1", ofJev()],
	perplexity: ["guardian-1-decider", ofJev()],
	deepinfra: ["nemotron-3.5-decision-8b", ofJev()],
	cloudflare: ["clef-2", ofClef()],
	gemini: ["gemini-decision-2", ofGemini()],
};
for (const [name, [model, upstream]] of Object.entries(PROVIDERS)) {
	const messages = [
		{
			role: "user",
			content: [
				{ type: "input_text", text: "One" },
				{ type: "input_text", text: "Two" },
			],
		},
		{ type: "message", role: "user", content: "Three" },
	];
	decide(
		`good/${name}`,
		{ model },
		{ upstream, expect: 200, cross: name === "typesafe" },
	);
	decide(
		`good/${name}-messages`,
		{ model, input: messages, safety_identifier: "somebody", extra: 1 },
		{
			upstream,
			expect: 200,
			coldOnly: true,
			headers: { "x-debug": "true" },
		},
	);
	decide(
		`good/${name}-own-key`,
		{ model },
		{ upstream, expect: 200, coldOnly: true, tenant: "decides" },
	);
	decide(
		`good/${name}-odd`,
		{ model },
		{ upstream: says([1, { usage }]), coldOnly: true },
	);
	decide(
		`good/${name}-uncounted`,
		{ model },
		{
			upstream: says({ answers: [], result: { answers: { a: 1 } } }),
			coldOnly: true,
		},
	);
}
decide(
	"good/own-headers",
	{},
	{
		upstream: ofJev(),
		expect: 200,
		headers: {
			"x-request-id": " mine-1 ",
			"x-source": "example.com",
			"HTTP-Referer": "https://other.example/",
			"X-LLMGateway-Team": "a",
		},
	},
);
decide(
	"good/long",
	{ input: "é".repeat(16_100) },
	{ upstream: ofJev(), expect: 200, coldOnly: true },
);
decide(
	"good/long-tier",
	{ model: LUNA },
	{
		upstream: ofLuna({ usage: { input_tokens: 300_000, output_tokens: 1 } }),
		expect: 200,
	},
);
decide(
	"good/long-tier-azure",
	{ model: `azure/${LUNA}` },
	{
		upstream: ofLuna({
			usage: {
				input_tokens: 300_000,
				input_tokens_details: { cached_tokens: 299_999, cache_write_tokens: 5 },
			},
		}),
		expect: 200,
	},
);
decide("good/nothing-said", {}, { upstream: reply(""), expect: 200 });
decide(
	"good/no-json",
	{ model: LUNA },
	{ upstream: reply("hello"), expect: 200 },
);
systemOne("good/plain", {}, { upstream: ofJev(), expect: 200, cross: true });
systemOne(
	"good/text",
	{ state: "Twice!", user: "somebody" },
	{ upstream: ofJev(), expect: 200, headers: { "x-debug": "true" } },
);
systemOne(
	"good/uncounted",
	{},
	{ upstream: ofJev({ usage: { input_tokens: "5" } }), expect: 200 },
);
systemOne(
	"good/part-of-a-token",
	{},
	{
		upstream: ofJev({ usage: { input_tokens: 10.5, output_tokens: -1 } }),
		expect: 200,
	},
);
systemOne(
	"good/own-key",
	{},
	{ upstream: ofJev(), expect: 200, tenant: "decides" },
);

// Pictures --------------------------------------------------------------------------------------

const PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPj/HwADBwIAMCbHYQAAAABJRU5ErkJggg==";
const HOST = "https://pictures.example";
const hosted = (type, bytes = Buffer.from(PNG, "base64"), more = {}) =>
	reply(bytes, { ...more, headers: { "content-type": type, ...more.headers } });
const PLACES = {
	"/cat.png": hosted("image/png"),
	"/cat.jpg": hosted("image/jpg; charset=x"),
	"/cat.webp": hosted("image/webp"),
	"/cat.gif": hosted("image/gif"),
	"/cat.bin": hosted("application/octet-stream"),
	"/cat.html": hosted("text/html", Buffer.from("<p>")),
	"/gone": reply("", { status: 404 }),
	"/moved": reply("", {
		status: 302,
		headers: { location: `${HOST}/cat.png` },
	}),
	"/large": hosted("image/png", Buffer.alloc(4_300_000, 1)),
	"/cut": hosted("image/png", Buffer.from(PNG, "base64"), { cutAt: 9 }),
	"/none": dropBeforeHeaders(),
	"/late": hosted("image/png", Buffer.from(PNG, "base64"), { delayMs: 11_000 }),
};
/** Hosts of pictures answer by their path, the provider with `answer`. */
const serving = (answer) => (request) =>
	request.target.host === "pictures.example"
		? PLACES[request.target.path](request)
		: answer(request);
const picture = (url, detail) => ({
	type: "input_image",
	image_url: url,
	detail,
});
const inline = (type = "image/png") => picture(`data:${type};base64,${PNG}`);
const seen = (...content) => ({
	input: [
		{
			role: "user",
			content: [
				{ type: "input_text", text: "Look:" },
				...content,
				{ type: "input_text", text: "Well?" },
			],
		},
	],
	questions: QUESTIONS,
});
const SEEING = {
	typesafe: [JEV, ofJev()],
	openai: [LUNA, ofLuna()],
	perplexity: ["guardian-1-decider", ofJev()],
	cloudflare: ["clef-2", ofClef()],
	gemini: ["gemini-decision-2", ofGemini()],
};
for (const [name, [model, answer]] of Object.entries(SEEING)) {
	const look = (what, content, more = {}) =>
		decide(
			`pictures/${name}/${what}`,
			{ model, ...seen(...content) },
			{ upstream: serving(answer), coldOnly: true, ...more },
		);
	look("inline", [inline(), inline("image/jpg")], {
		expect: 200,
		coldOnly: false,
	});
	look(
		"remote",
		[picture(`${HOST}/cat.png`, "original"), picture(`${HOST}/cat.jpg`, "low")],
		{ expect: 200 },
	);
	look("uncounted", [inline(), inline()], {
		upstream: serving(says({ result: { answers: { a: 1 } } })),
	});
	for (const [place] of Object.entries(PLACES).slice(2)) {
		look(`remote${place.replace("/", "-")}`, [picture(HOST + place)]);
	}
	look("plain-http", [picture("http://pictures.example/cat.png")]);
	look("inside", [picture("https://127.0.0.1/cat.png")]);
	look("with-login", [picture("https://ann:pw@pictures.example/cat.png")]);
	look("no-address", [picture("cat")]);
	look("nobody-pays", [picture(`${HOST}/cat.png`)], {
		tenant: "nocredits",
		expect: 402,
	});
}
decide(
	"pictures/unseen",
	{ model: "nemotron-3.5-decision-8b", ...seen(inline()) },
	{ upstream: silence(), expect: 400 },
);
decide(
	"pictures/file-elsewhere",
	{ ...seen({ type: "input_file", file_data: "data:audio/wav;base64,UklG" }) },
	{ upstream: silence(), expect: 400 },
);
decide(
	"pictures/slow",
	{ ...seen(picture(`${HOST}/slow`)) },
	{
		upstream: (request) =>
			request.target.host === "pictures.example"
				? silence()(request)
				: ofJev()(request),
		hangUpAfter: { ms: 900 },
		settleMs: 3000,
	},
);
// Each comes in time, all three together do not.
decide(
	"pictures/late-together",
	{ ...seen(...Array(3).fill(picture(`${HOST}/late`))) },
	{
		upstream: serving(ofJev()),
		slow: true,
		coldOnly: true,
		timeoutMs: 90_000,
		expect: 400,
	},
);
const part = (url) => ({ type: "image_url", image_url: { url } });
const boxes = {
	where: { type: "box", instructions: ["Where is", part(`${HOST}/cat.png`)] },
};
systemOne(
	"pictures/inline",
	{ state: { a: "x", b: part(`data:image/png;base64,${PNG}`) } },
	{ upstream: ofJev(), expect: 200 },
);
systemOne(
	"pictures/box",
	{ questions: boxes },
	{
		upstream: serving(
			ofJev({ answers: { where: { type: "box", box: { top: 0.1 } } } }),
		),
		expect: 200,
		coldOnly: true,
	},
);
systemOne(
	"pictures/assets",
	{ state: "See pic1", assets: { pic1: { format: "png", data_base64: PNG } } },
	{ upstream: ofJev(), expect: 200 },
);
systemOne(
	"pictures/assets-and-parts",
	{
		state: ["See pic1", part(`${HOST}/cat.png`)],
		assets: { pic1: { type: "image", format: "jpeg", data_base64: PNG } },
		questions: boxes,
	},
	{ upstream: serving(ofJev()), expect: 200, coldOnly: true },
);
systemOne(
	"pictures/legend",
	{
		questions: {
			7: {
				type: "score",
				instructions: "Which?",
				criteria: [part(`data:image/png;base64,${PNG}`), "none"],
			},
		},
	},
	{
		upstream: (request) =>
			ofJev({
				answers: {
					7: {
						type: "score",
						score: 0.1,
						legend: { ...request.json.questions[7].criteria },
					},
				},
			})(request),
		expect: 200,
	},
);
systemOne(
	"pictures/webp",
	{ state: part(`${HOST}/cat.webp`) },
	{ upstream: serving(ofJev()), coldOnly: true, expect: 400 },
);

// Files, and the hashes of videos ---------------------------------------------------------------

const file = (file_data) => ({ type: "input_file", file_data });
const VIDEO = file(
	`data:Video/MP4;base64,${Buffer.from("no real video").toString("base64")}`,
);
const media = seen(
	file("data:application/pdf;base64,JVBERg=="),
	VIDEO,
	file("data:audio/wav;base64,UklG"),
	inline(),
	VIDEO,
);
const GEMINI = "gemini-decision-2";
decide(
	"files/all",
	{ model: GEMINI, ...media },
	{ upstream: ofGemini(), expect: 200 },
);
decide(
	"files/other",
	{ model: GEMINI, ...seen(file("data:text/plain;base64,AAAA")) },
	{ upstream: silence(), expect: 400, coldOnly: true },
);
const hashed = (name, tenant, value, rows, files = media) =>
	decide(
		`files/hashes-${name}`,
		{ model: GEMINI, ...files },
		{
			upstream: ofGemini(),
			tenant,
			expect: 200,
			...setting({ classifier: "internal", ...value }),
			inspect: async (database) => {
				// Those of an earlier case may come as late as this.
				const read = async () =>
					(
						await database.query(
							`select organization_id, project_id, api_key_id, endpoint, direction, media, image_index, sha256, md5, sha1,
							pdq, pdq_quality, url_sha256, mime_type, bytes, skipped from image_hash_record where endpoint = 'decisions' order by image_index`,
						)
					).rows;
				let found = await read();
				for (let tries = 0; tries < 60 && found.length < rows; tries++) {
					await sleep(100);
					found = await read();
				}
				await database.query(
					"delete from image_hash_record where endpoint = 'decisions'",
				);
				return found;
			},
		},
	);
hashed("kept", "pinnedtier", { storeVideoHashes: true }, 2);
// 32 may wait, the others get a row without hashes.
hashed(
	"busy",
	"pinnedtier",
	{ storeVideoHashes: true },
	35,
	seen(...Array(35).fill(VIDEO)),
);
hashed("off", "pinnedtier", { storeVideoHashes: false }, 0);
hashed("enterprise", "enterprise", { storeVideoHashes: true }, 0);

// Failures of the provider ----------------------------------------------------------------------

for (const [name, status, error, expect] of [
	["bad-request", 400, { error: { message: "Input is too long" } }, 400],
	["bad-request-text", 400, "Input is too long", 400],
	["bad-key", 401, { error: { message: "Incorrect API key" } }, 502],
	["no-funds", 402, { error: { message: "Payment required" } }, 502],
	["limit", 429, { error: { message: "Slow down" } }, 502],
	["broken", 500, "oops", undefined],
	["overloaded", 503, { error: { message: "Overloaded" } }, undefined],
	["gone", 404, "", undefined],
	["gone-for-good", 410, { error: "Gone" }, 410],
	["empty", 422, "", 422],
	["null", 422, "null", 422],
	["list", 422, [1, 2], 422],
	["odd-status", 299, { answers }, 200],
	["no-status", 700, "x", undefined],
	["unchanged", 304, "", undefined],
	[
		"filtered",
		400,
		{ error: { message: "blocked", code: "content_filter" } },
		undefined,
	],
]) {
	decide(
		`failed/${name}`,
		{},
		{
			upstream: wrong(status, error),
			expect,
			poisons: status === 401 || status === 402,
		},
	);
}
const BLOCKED = wrong(400, {
	error: { message: "blocked", code: "safety_identifier_blocked" },
});
decide("failed/blocked-identifier", { model: LUNA }, { upstream: BLOCKED });
decide("failed/blocked-identifier-unsent", {}, { upstream: BLOCKED });
decide(
	"failed/retry-after",
	{},
	{ upstream: wrong(429, "slow", { "retry-after": "7" }) },
);
decide(
	"failed/redirect",
	{},
	{ upstream: wrong(302, "", { location: "https://elsewhere.example/" }) },
);
decide(
	"failed/no-connection",
	{},
	{ upstream: dropBeforeHeaders(), expect: 502 },
);
decide("failed/timeout", {}, { upstream: silence(), expect: 504 });
decide(
	"failed/cut-off",
	{},
	{ upstream: says({ answers }, { cutAt: 9 }), expect: 502 },
);
decide(
	"failed/cut-off-refusal",
	{},
	{ upstream: says({ error: "no" }, { status: 400, cutAt: 5 }), expect: 502 },
);
const CLEF = { model: "clef-2" };
decide("failed/clef-empty", CLEF, {
	upstream: ofClef({ result: { answers: {} } }),
});
decide("failed/clef-null", CLEF, {
	upstream: ofClef({ result: null, errors: [{ code: 5, message: "No room" }] }),
});
decide("failed/clef-refusal", CLEF, {
	upstream: wrong(413, { success: false, errors: [{ message: "Too large" }] }),
	expect: 413,
});
decide("failed/clef-refusal-without-words", CLEF, {
	upstream: wrong(422, { success: false, errors: [] }),
	expect: 422,
});
decide("failed/clef-text", CLEF, { upstream: wrong(422, "No"), expect: 422 });
decide(
	"failed/own-key",
	{},
	{
		tenant: "decides",
		upstream: wrong(401, { error: { message: "Bad key" } }),
		poisons: true,
	},
);
decide(
	"failed/own-key-unreached",
	{},
	{ tenant: "decides", upstream: dropBeforeHeaders(), expect: 502 },
);
const KEYS = { env: "keys", poisons: true };
decide(
	"failed/second-key",
	{ model: LUNA },
	{ ...KEYS, upstream: [wrong(500, "oops"), ofLuna()], expect: 200 },
);
decide(
	"failed/second-key-after-401",
	{},
	{ ...KEYS, upstream: [wrong(401, "no"), ofJev()], expect: 200 },
);
decide(
	"failed/second-key-connection",
	{},
	{ ...KEYS, upstream: [dropBeforeHeaders(), ofJev()], expect: 200 },
);
decide("failed/second-key-clef", CLEF, {
	...KEYS,
	upstream: [ofClef({ result: {} }), ofClef()],
	expect: 200,
});
decide("failed/both-keys", {}, { ...KEYS, upstream: wrong(500, "oops") });
decide(
	"failed/no-second-try",
	{},
	{
		...KEYS,
		upstream: [wrong(400, { error: { message: "bad" } }), ofJev()],
		expect: 400,
	},
);
decide(
	"failed/second-own-key",
	{},
	{
		tenant: "decides_twice",
		poisons: true,
		upstream: [wrong(500, "oops"), ofJev()],
		expect: 200,
	},
);
decide("failed/second-key-with-picture", seen(picture(`${HOST}/cat.png`)), {
	...KEYS,
	upstream: (request) =>
		request.target.host === "pictures.example"
			? PLACES["/cat.png"](request)
			: (request.record.nth < 1 ? wrong(500, "oops") : ofJev())(request),
	expect: 200,
});
systemOne(
	"failed/bad-request",
	{},
	{ upstream: wrong(400, { error: "no" }), expect: 400 },
);
systemOne("failed/broken", {}, { upstream: wrong(500, "oops") });
// Late enough for the provider to be asked on a busy machine, and before the gateways give it up.
const LEAVES = { hangUpAfter: { ms: 1500 }, settleMs: 1500 };
decide("left/waiting", {}, { upstream: silence(), ...LEAVES });
decide(
	"left/early",
	{},
	{ upstream: ofJev(), hangUpAfter: { ms: 0 }, settleMs: 2500 },
);
// Who has pictures and is gone before they are loaded has nothing asked and nothing logged.
decide("left/early-inline", seen(inline()), {
	upstream: ofJev(),
	hangUpAfter: { ms: 0 },
	settleMs: 2500,
});
decide("left/early-linked", seen(picture(`${HOST}/cat.png`)), {
	upstream: serving(ofJev()),
	hangUpAfter: { ms: 0 },
	settleMs: 2500,
});
systemOne("left/waiting", {}, { upstream: silence(), ...LEAVES });

// Who pays --------------------------------------------------------------------------------------

const pays = (name, tenant, expect, more = {}, body = {}) =>
	decide(`pays/${name}`, body, { tenant, upstream: ofJev(), expect, ...more });
pays("nobody", "nocredits", 402);
pays("own-key-missing", "apikeysmode", 400);
pays("own-key", "decides_twice", 200);
pays("own-key-hybrid", "decides_hybrid", 200);
pays("nobody-hybrid", "decides_poor", 402);
pays(
	"wrong-resource",
	"decides_wrong",
	400,
	{},
	{ model: "microsoft-decision-1.1" },
);
pays("no-account", "decides_wrong", 400, {}, CLEF);
for (const [name, model, upstream] of [
	["azure", "microsoft-decision-1.1", ofJev()],
	["cloudflare", "clef-2", ofClef()],
	["deepinfra", "nemotron-3.5-decision-8b", ofJev()],
]) {
	pays(
		`elsewhere-${name}`,
		"decides_elsewhere",
		undefined,
		{ upstream },
		{ model },
	);
}
pays("nothing-kept", "noretention", 200);
pays("coding-plan", "dev_fresh", 403);
pays("strictly", "decides_strictly", undefined);
for (const [tenant] of DOORS) {
	decide(`who/${tenant}`, {}, { tenant, upstream: ofJev(), coldOnly: true });
}
for (const tenant of [
	"decides_alias",
	"decides_not_jev",
	"decides_not_here",
	"decides_cheap",
	"decides_paid",
]) {
	decide(`rules/${tenant}`, {}, { tenant, upstream: ofJev() });
	decide(
		`rules/${tenant}-by-alias`,
		{ model: "typesafe/jev-latest" },
		{ tenant, upstream: ofJev(), coldOnly: true },
	);
}
for (const tenant of [
	"guest_paying",
	"guest_empty",
	"guest_test",
	"guest_scoped",
	"guest_frozen",
	"guest_expired",
	"guest_origin",
	"guest_hybrid",
]) {
	decide(`guests/${tenant}`, {}, { tenant, upstream: ofJev() });
	systemOne(
		`guests/${tenant}`,
		{},
		{ tenant, upstream: ofJev(), coldOnly: true },
	);
}

const stamps = {
	created_at: "2026-01-02 03:04:05.6789",
	updated_at: "2026-01-02 03:04:05.6789",
};
/** Rows for one case. They go again in the opposite order, as they refer to each other. */
const withRows = (rows) => ({
	before: async (_redis, database) => {
		for (const [table, row] of rows) {
			await database.query(upsert(table, { ...stamps, ...row }));
		}
	},
	after: async (_redis, database) => {
		for (const [table, row] of rows.toReversed()) {
			await database.query(`delete from "${table}" where id = $1`, [row.id]);
		}
	},
});
pays(
	"less",
	"t05",
	200,
	withRows([
		[
			"discount",
			{
				id: "parity-decision-discount",
				provider: "typesafe",
				discount_percent: "0.35",
			},
		],
	]),
);
pays("capped", "decides_capped", 429, { warmUp: 1 });
pays(
	"capped-twice",
	"decides_capped",
	429,
	{ warmUp: 1 },
	{ model: "guardian-1-decider" },
);
pays("switched-off", "decides_capped", 429, {}, { model: LUNA });

// Listings of carriers --------------------------------------------------------------------------

const NEW = "parity-decider";
const listed = (id, provider, row = {}) => [
	"model_provider_mapping",
	{
		id: `parity-decides-${id}`,
		model_id: NEW,
		provider_id: provider,
		external_id: `listed-${id}`,
		source: "airside",
		streaming: false,
		decisions: true,
		input_price: "0.0000015",
		output_price: "0",
		...row,
	},
];
const modelRow = (columns = {}) => [
	"model",
	{
		id: NEW,
		name: "Decider",
		description: "Only here",
		family: "parity",
		released_at: "2026-02-03 04:05:06.789",
		output: JSON.stringify(["decision"]),
		...columns,
	},
];
const carried = (name, rows, body = {}, more = {}) =>
	decide(
		`carriers/${name}`,
		{ model: NEW, ...body },
		{ upstream: ofLuna(), ...withRows(rows), ...more },
	);
const cloud = carrier("one");
const KEY_ONE = await managed("parity-cloud-one");
const KEY_TWO = await managed("parity-cloud-two");
carried(
	"alone",
	[
		...cloud,
		modelRow(),
		listed("new", "parity-cloud-one", {
			request_price: "0.001",
			cached_input_price: "0.0000005",
		}),
		KEY_ONE,
	],
	{},
	{ expect: 200, cross: true },
);
carried(
	"alone-named",
	[...cloud, modelRow(), listed("new", "parity-cloud-one"), KEY_ONE],
	{ model: `parity-cloud-one/${NEW}` },
	{ expect: 200 },
);
carried("without-key", [
	...cloud,
	modelRow(),
	listed("new", "parity-cloud-one"),
]);
carried(
	"sees-nothing",
	[...cloud, modelRow(), listed("new", "parity-cloud-one"), KEY_ONE],
	seen(inline()),
	{ expect: 400 },
);
carried(
	"sees",
	[
		...cloud,
		modelRow(),
		listed("new", "parity-cloud-one", { vision: true }),
		KEY_ONE,
	],
	seen(inline()),
	{ expect: 200 },
);
carried(
	"cheapest",
	[
		...cloud,
		...carrier("two"),
		modelRow(),
		listed("dear", "parity-cloud-one", { input_price: "0.000002" }),
		listed("cheap", "parity-cloud-two", { input_price: "0.0000019" }),
		KEY_ONE,
		KEY_TWO,
	],
	{},
	{ expect: 200 },
);
carried(
	"same-price",
	[
		...cloud,
		...carrier("two"),
		modelRow(),
		listed("b", "parity-cloud-two"),
		listed("a", "parity-cloud-one"),
		KEY_ONE,
		KEY_TWO,
	],
	{},
	{ expect: 200 },
);
carried(
	"known-provider",
	[modelRow(), listed("openai", "openai")],
	{},
	{ expect: 200 },
);
carried(
	"over",
	[
		...cloud,
		modelRow(),
		listed("new", "parity-cloud-one", {
			deactivated_at: "2026-01-01 00:00:00",
		}),
		KEY_ONE,
	],
	{},
	{ expect: 400 },
);
carried(
	"not-for-decisions",
	[
		...cloud,
		modelRow(),
		listed("new", "parity-cloud-one", { decisions: false }),
		KEY_ONE,
	],
	{},
	{ expect: 400 },
);
carried(
	"paused",
	[
		...cloud,
		modelRow(),
		listed("new", "parity-cloud-one", { status: "inactive" }),
		KEY_ONE,
	],
	{},
	{ expect: 400 },
);
carried(
	"carrier-gone",
	[
		...carrier("one", { status: "revoked" }),
		modelRow(),
		listed("new", "parity-cloud-one"),
		KEY_ONE,
	],
	{},
	{ expect: 400 },
);
carried(
	"other-output",
	[
		...cloud,
		modelRow({ output: JSON.stringify(["text"]) }),
		listed("new", "parity-cloud-one"),
		KEY_ONE,
	],
	{},
	{ expect: 400 },
);
carried(
	"free",
	[
		...cloud,
		modelRow({ free: true }),
		listed("new", "parity-cloud-one", { input_price: "0" }),
		KEY_ONE,
	],
	{},
	{ tenant: "nocredits" },
);
carried(
	"free-for-tests",
	[
		...cloud,
		modelRow({ free: true }),
		listed("new", "parity-cloud-one", { input_price: "0" }),
		KEY_ONE,
	],
	{},
	{ tenant: "guest_test" },
);
carried(
	"replaces",
	[listed("replaces", "typesafe", { model_id: JEV, input_price: "0.000009" })],
	{ model: JEV },
	{ expect: 200 },
);
carried(
	"replaces-by-alias",
	[listed("replaces", "typesafe", { model_id: JEV })],
	{ model: "jev-latest" },
	{ expect: 200 },
);
carried(
	"withdrawn",
	[listed("withdrawn", "typesafe", { model_id: JEV, status: "inactive" })],
	{ model: JEV },
	{ expect: 400 },
);
carried(
	"besides",
	[
		...cloud,
		listed("besides", "parity-cloud-one", {
			model_id: JEV,
			input_price: "0.00000001",
		}),
		KEY_ONE,
	],
	{ model: JEV },
	{ upstream: ofJev(), expect: 200 },
);
carried(
	"failure",
	[...cloud, modelRow(), listed("new", "parity-cloud-one"), KEY_ONE],
	{},
	{ upstream: wrong(500, "oops") },
);
carried(
	"rule-against",
	[...cloud, modelRow(), listed("new", "parity-cloud-one"), KEY_ONE],
	{},
	{ tenant: "decides_cheap" },
);
carried(
	"policy",
	[...cloud, modelRow(), listed("new", "parity-cloud-one"), KEY_ONE],
	{},
	{ tenant: "decides_strictly" },
);
systemOne(
	"carriers/not-here",
	{ model: NEW },
	{
		upstream: silence(),
		...withRows([...cloud, modelRow(), listed("new", "parity-cloud-one")]),
		expect: 400,
	},
);

const eu = casesWith({ model: JEV, env: "eu" });
const inEurope = (name, rows, body = {}, more = {}) =>
	eu.call(`decisions/eu/${name}`, {
		path: "/v1/decisions",
		body: { model: NEW, input: "Hi", questions: ONE, ...body },
		upstream: ofLuna(),
		...withRows(rows),
		...more,
	});
inEurope("none", [], { model: JEV });
inEurope("root-only", [modelRow(), listed("root", "aws-bedrock")]);
const prices = { cached_input_price: "0.00000017", request_price: "0.0003" };
const AMAZON = [
	modelRow(),
	listed("root", "aws-bedrock"),
	listed("eu", "aws-bedrock", { region: "eu", ...prices }),
];
inEurope("answer", AMAZON, {}, { tenant: "decides_abroad", expect: 200 });
inEurope(
	"answer-beside-global",
	[...AMAZON, listed("global", "aws-bedrock", { region: "global" })],
	{},
	{ tenant: "decides_abroad", expect: 200 },
);
inEurope(
	"region-of-a-workspace",
	[
		modelRow(),
		listed("root", "alibaba"),
		listed("eu", "alibaba", { region: "eu-frankfurt" }),
	],
	{},
	{ expect: 400 },
);
inEurope("region", [
	modelRow(),
	listed("root", "aws-bedrock"),
	listed("eu", "aws-bedrock", { region: "eu", input_price: "0.000003" }),
	listed("global", "aws-bedrock", { region: "global" }),
]);
