// embeddings/* and moderations/*: POST /v1/embeddings and /v1/moderations with every provider, who pays, and every way
// they can end.
import { dropBeforeHeaders, reply, silence } from "../lib/answers.mjs";

// The scripted provider's ordinary answer serves the classifier too, so the cases of the content filter keep it.

import { casesWith } from "../lib/cases.mjs";
import { orgId } from "../lib/seed.mjs";

const SMALL = "text-embedding-3-small";
const { call } = casesWith({ model: SMALL, env: "all" });

function embed(name, body, options = {}) {
	call(`embeddings/${name}`, {
		path: "/v1/embeddings",
		body:
			typeof body === "string"
				? body
				: { model: SMALL, input: "Zoë says \u{1f600} hello.", ...body },
		...options,
	});
}

const HEADERS = { "x-request-id": "req_parity1" };
const good = (count = 1, embedding = [0.25, -1e-7, 3]) =>
	reply(
		{
			object: "list",
			data: Array.from({ length: count }, (_, index) => ({
				object: "embedding",
				index,
				embedding,
			})),
			model: "upstream-name",
			usage: { prompt_tokens: 8, total_tokens: 8 },
		},
		{ headers: HEADERS },
	);
const wrong = (status, error, headers = {}) =>
	reply(error, { status, headers: { ...HEADERS, ...headers } });

// Refused before anybody is asked ---------------------------------------------------------------

const refused = (name, body, expect = 400, more = {}) =>
	embed(`refused/${name}`, body, { expect, upstream: silence(), ...more });
refused("no-input", { input: undefined });
refused("wrong-types", {
	input: { a: 1 },
	dimensions: 0,
	encoding_format: "hex",
});
refused("mixed-input", { input: ["a", 1] });
refused("not-an-object", "[1]");
refused("no-json", "{");
refused("empty", "");
refused("content-type", {}, 415, { headers: { "Content-Type": "text/plain" } });
refused("content-type-behind", {}, 415, {
	headers: { "Content-Type": "text/plain; application/json" },
});
refused("no-such-model", { model: "embedding-9" });
refused("half-a-character", { model: "embedding-\ud83d" });
refused("chat-model", { model: "gpt-4o-mini" });
refused("other-provider", { model: `groq/${SMALL}` });
refused("token-ids-google", { model: "gemini-embedding-001", input: [1, 2] });
refused("no-key", {}, 401, { headers: { Authorization: null } });
refused("unknown-key", {}, 401, {
	headers: { Authorization: "Bearer nobody" },
});
refused("source", {}, 400, { headers: { "x-source": "not a source!" } });
refused("batch-vertex", {
	model: "google-vertex/gemini-embedding-001",
	input: ["a", "b"],
});
refused("batch-bedrock", { model: "titan-embed-text-v2", input: ["a", "b"] });
refused("size-bedrock", { model: "titan-embed-text-v2", dimensions: 7 });

// Every provider ---------------------------------------------------------------------------------

const values = [0.25, -1e-7, 3];
const int8 = Buffer.from([1, 255, 128, 127]).toString("base64");
const predictions = (count, statistics) =>
	reply({
		predictions: Array.from({ length: count }, () => ({
			embeddings: { values, statistics },
		})),
	});
const PROVIDERS = {
	openai: [`openai/${SMALL}`, good()],
	azure: [`azure/${SMALL}`, good()],
	"ai-studio": [
		"google-ai-studio/gemini-embedding-001",
		reply({ embedding: { values }, usageMetadata: { promptTokenCount: 5 } }),
	],
	vertex: ["text-embedding-005", predictions(1, { token_count: 7 })],
	bedrock: [
		"titan-embed-text-v2",
		reply({ embedding: values, inputTextTokenCount: 4 }),
	],
	"bedrock-region": [
		"titan-embed-text-v2:us-east-1",
		reply({ embedding: values, inputTextTokenCount: 4 }),
	],
	perplexity: [
		"pplx-embed-v2-context-9b",
		reply({
			data: [{ index: 0, embedding: int8 }],
			usage: { prompt_tokens: 6 },
		}),
	],
	deepinfra: ["bge-m3", good()],
	hetzner: ["hetzner/bge-m3", good()],
	nebius: ["nebius/qwen3-embedding-8b", good()],
	tencent: ["kinfra-text-embedding-4b", good()],
	cohere: ["embed-v5.0-pro", good()],
};
for (const [name, [model, upstream]] of Object.entries(PROVIDERS)) {
	embed(`good/${name}`, { model }, { upstream, expect: 200 });
	embed(
		`good/${name}-base64`,
		{ model, encoding_format: "base64", input_type: "query", user: "somebody" },
		{ upstream, expect: 200, coldOnly: true },
	);
}
embed(
	"good/many",
	{ input: ["a", "", "c"] },
	{ upstream: good(3), expect: 200 },
);
embed(
	"good/token-ids",
	{ input: [[1, 2], [3]] },
	{ upstream: good(2), expect: 200 },
);
embed("good/packed", {}, { upstream: good(1, "AACAPw=="), expect: 200 });
embed("good/dimensions", { dimensions: 3 }, { upstream: good(), expect: 200 });
embed(
	"good/without-usage",
	{},
	{ upstream: reply({ data: [{ embedding: values }] }), expect: 200 },
);
embed(
	"good/ai-studio-many",
	{
		model: "google-ai-studio/gemini-embedding-2",
		input: ["a", "b"],
		dimensions: 3,
	},
	{ upstream: reply({ embeddings: [{ values }, { values }] }), expect: 200 },
);
embed(
	"good/vertex-many",
	{ model: "text-embedding-005", input: ["a", "b"], dimensions: 3 },
	{ upstream: predictions(2), expect: 200 },
);
embed(
	"good/own-headers",
	{},
	{
		upstream: good(),
		expect: 200,
		headers: {
			"x-request-id": " mine-1 ",
			"x-source": "example.com",
			"x-debug": "true",
			"X-LLMGateway-Team": "a",
		},
	},
);

// Failures of the provider ------------------------------------------------------------------------

for (const [name, status, error, expect] of [
	["bad-request", 400, { error: { message: "Input is too long" } }, 400],
	["bad-request-text", 400, "Input is too long", 400],
	["bad-key", 401, { error: { message: "Incorrect API key" } }, 502],
	["no-funds", 402, { error: { message: "Payment required" } }, 502],
	["limit", 429, { error: { message: "Slow down" } }, 502],
	["broken", 500, "oops", 500],
	["overloaded", 503, { error: { message: "Overloaded" } }, 503],
	["gone", 404, "", undefined],
	["list", 422, [1, 2], 422],
	[
		"blocked-identifier",
		400,
		{ error: { message: "blocked", code: "safety_identifier_blocked" } },
		undefined,
	],
]) {
	embed(
		`failed/${name}`,
		{},
		{ upstream: wrong(status, error), expect, poisons: status === 401 },
	);
}
embed(
	"failed/retry-after",
	{},
	{ upstream: wrong(429, "slow", { "retry-after": "7" }) },
);
embed(
	"failed/redirect",
	{},
	{ upstream: wrong(302, "", { location: "https://elsewhere.example/" }) },
);
embed(
	"failed/no-connection",
	{},
	{ upstream: dropBeforeHeaders(), expect: 502 },
);
embed("failed/timeout", {}, { upstream: silence(), expect: 504 });
embed(
	"failed/cut-off",
	{},
	{
		upstream: reply({ data: [{ embedding: values }] }, { cutAt: 9 }),
		expect: 502,
	},
);
embed("failed/no-json", {}, { upstream: reply("<html></html>"), expect: 502 });
embed(
	"failed/too-few",
	{ input: ["a", "b"] },
	{ upstream: good(1), expect: 502 },
);
embed(
	"failed/other-size",
	{ dimensions: 4 },
	{ upstream: good(), expect: 502 },
);
embed(
	"failed/error-in-200",
	{},
	{ upstream: reply({ error: { message: "no", code: 429 } }) },
);
const KEYS = { env: "keys", poisons: true };
embed(
	"failed/second-key",
	{},
	{ ...KEYS, upstream: [wrong(500, "oops"), good()], expect: 200 },
);
embed(
	"failed/second-key-after-401",
	{},
	{ ...KEYS, upstream: [wrong(401, "no"), good()], expect: 200 },
);
embed(
	"failed/second-key-connection",
	{},
	{ ...KEYS, upstream: [dropBeforeHeaders(), good()], expect: 200 },
);
embed(
	"failed/both-keys",
	{},
	{ ...KEYS, upstream: wrong(500, "oops"), expect: 500 },
);
embed(
	"failed/no-second-try",
	{},
	{
		...KEYS,
		upstream: [wrong(400, { error: { message: "bad" } }), good()],
		expect: 400,
	},
);
embed(
	"left/waiting",
	{},
	{ upstream: silence(), hangUpAfter: { ms: 300 }, settleMs: 700 },
);

// Who pays ----------------------------------------------------------------------------------------

const pays = (name, tenant, expect, more = {}) =>
	embed(`pays/${name}`, {}, { tenant, upstream: good(), expect, ...more });
pays("nobody", "nocredits", 402);
pays("spent", "lowcredits", undefined);
pays("own-key-missing", "apikeysmode", 400);
pays("platform-for-hybrid", "hybrid", 200);
pays("own-key", "byok", 200);
pays("own-key-hybrid", "hybridbyok", 200);
pays("own-key-refused", "byok", 502, {
	upstream: wrong(401, { error: { message: "Bad key" } }),
	poisons: true,
});
pays("nothing-kept", "noretention", 200);
pays("coding-plan", "dev_fresh", 403);
pays("chat-plan", "chat_plus", undefined);
pays("chat-plan-spent", "chat_spent", 402);
pays("ended-plan", "dev_ended_empty", 402);
for (const tenant of [
	...["keyoff", "keydeleted", "keyexpired", "orgoff", "orgdeleted"],
	...["projectoff", "projectdeleted", "keylimit", "iamprovider", "iamallow"],
	...["projectspent", "memberspent", "outsider", "developerout"],
]) {
	embed(`who/${tenant}`, {}, { tenant, upstream: good() });
}

// The content filter ------------------------------------------------------------------------------

const setting = (value) => ({
	env: "openai",
	tenant: "pinnedtier",
	before: async (_, database) => {
		await database.query(
			`insert into system_setting (id, enabled, value) values ('content_filter', true, $1)
			on conflict (id) do update set value = excluded.value`,
			[
				JSON.stringify({
					classifier: "internal",
					moderateEmbeddings: true,
					...value,
				}),
			],
		);
	},
	after: async (_, database) => {
		await database.query(
			"delete from system_setting where id = 'content_filter'",
		);
	},
});
const LOGS = { providerIds: ["openai"] };
const BLOCKS = { enforceProviderIds: ["openai"] };
for (const [name, value, input, expect] of [
	["logs-harmless", LOGS, "Say hello.", 200],
	["logs-harmful", LOGS, "classify:harmful", 200],
	["logs-error", LOGS, "classify:500", 200],
	["blocks-harmless", BLOCKS, ["Say hello.", ""], 200],
	["blocks-harmful", BLOCKS, ["fine", "classify:harmful"], 403],
	["blocks-minors", BLOCKS, "classify:minors", 403],
	["blocks-error", BLOCKS, "classify:500", 200],
	["token-ids", BLOCKS, [[1, 2]], 200],
	["no-text", BLOCKS, "", 200],
	[
		"not-for-embeddings",
		{ ...BLOCKS, moderateEmbeddings: false },
		"classify:harmful",
		200,
	],
	["other-provider", { enforceProviderIds: ["groq"] }, "classify:harmful", 200],
]) {
	embed(
		`filter/${name}`,
		{ input },
		{
			...setting(value),
			expect,
			settleMs: 600,
			coldOnly: true,
		},
	);
}

// Moderations -------------------------------------------------------------------------------------

function moderate(name, body, options = {}) {
	call(`moderations/${name}`, {
		path: "/v1/moderations",
		body: typeof body === "string" ? body : { input: "I say hello.", ...body },
		...options,
	});
}
const verdict = reply(
	{
		id: "modr-1",
		model: "omni-moderation-2099-09-26",
		results: [
			{
				flagged: false,
				categories: { a: false },
				category_scores: { a: 1.5e-7 },
			},
		],
	},
	{ headers: HEADERS },
);
const image = {
	type: "image_url",
	image_url: { url: "https://example.com/a.png" },
};
for (const [name, body] of Object.entries({
	text: {},
	texts: { input: ["a", "b"] },
	items: { input: [{ type: "text", text: "a", more: 1 }, image] },
	canonical: { model: "openai/openai-moderation" },
	pseudo: { model: "openai-moderation" },
	named: { model: "omni-moderation-2099-09-26", user: "me" },
	"with-provider": {
		model: "openai/omni-moderation-latest",
		safety_identifier: "x",
	},
})) {
	moderate(`good/${name}`, body, { upstream: verdict, expect: 200 });
}
moderate("good/no-object", {}, { upstream: reply("text"), expect: 200 });
for (const [name, body, expect, more] of [
	["no-input", { input: undefined }, 400],
	["wrong-item", { input: [{ type: "video" }] }, 400],
	["no-json", "{", 400],
	[
		"source-before-key",
		{},
		400,
		{ "x-source": "not a source!", Authorization: null },
	],
	["no-key", {}, 401, { Authorization: null }],
	["unknown-key", {}, 401, { Authorization: "Bearer nobody" }],
]) {
	moderate(`refused/${name}`, body, {
		upstream: silence(),
		expect,
		headers: more,
	});
}
for (const [name, status, error] of [
	["bad-request", 400, { error: { message: "No" } }],
	["bad-request-text", 400, "No"],
	["empty", 422, ""],
	["bad-key", 401, { error: { message: "Incorrect API key" } }],
	["limit", 429, { error: { message: "Slow down" } }],
	["broken", 500, "oops"],
]) {
	moderate(
		`failed/${name}`,
		{},
		{ upstream: wrong(status, error), poisons: true },
	);
	moderate(
		`failed/${name}-second-key`,
		{},
		{ ...KEYS, upstream: [wrong(status, error), verdict] },
	);
}
moderate(
	"failed/both-keys",
	{},
	{ ...KEYS, upstream: wrong(500, "oops"), expect: 500 },
);
moderate(
	"failed/no-connection",
	{},
	{ upstream: dropBeforeHeaders(), expect: 502, poisons: true },
);
moderate(
	"failed/timeout",
	{},
	{ upstream: silence(), expect: 504, poisons: true },
);
moderate(
	"left/waiting",
	{},
	{
		upstream: silence(),
		hangUpAfter: { ms: 1000 },
		settleMs: 700,
		poisons: true,
	},
);
// Whoever leaves before the provider is asked goes unnoticed, and pays.
moderate(
	"left/early",
	{},
	{
		upstream: verdict,
		hangUpAfter: { ms: 2, early: true },
		settleMs: 2500,
		coldOnly: true,
	},
);
for (const tenant of [
	...[
		"nocredits",
		"apikeysmode",
		"hybrid",
		"byok",
		"hybridbyok",
		"noretention",
	],
	...[
		"dev_fresh",
		"dev_spent",
		"dev_hybrid_spent",
		"chat_spent",
		"iamprovider",
	],
	...["iamallow", "iamdeny", "keyoff", "projectdeleted", "orgoff", "keylimit"],
]) {
	moderate(`who/${tenant}`, {}, { tenant, upstream: verdict });
}
moderate(
	"who/byok-refused",
	{},
	{ tenant: "byok", ...KEYS, upstream: wrong(401, "no") },
);

/** A cap on what one organization sends to the model behind the endpoint. */
const capped = (name, columns, body, expect, options = {}) =>
	moderate(`caps/${name}`, body, {
		tenant: "pinnedtier",
		upstream: verdict,
		expect,
		coldOnly: true,
		before: async (_, database) => {
			await database.query(
				`insert into rate_limit (id, organization_id, provider, model, max_rpm)
				values ('parity-moderation-cap', $1, $2, $3, $4) on conflict (id) do update set max_rpm = excluded.max_rpm`,
				[orgId("pinnedtier"), "openai", "openai-moderation", columns.max_rpm],
			);
		},
		after: async (_, database) => {
			await database.query(
				"delete from rate_limit where id = 'parity-moderation-cap'",
			);
		},
		...options,
	});
const NAMED = { model: "openai/openai-moderation" };
capped("room", { max_rpm: 5 }, {}, 200);
// The request that fills a cap runs without `before`, so this one is in the seed.
const FULL = { tenant: "moderationcapped", warmUp: 1, upstream: verdict };
moderate("caps/full", {}, { ...FULL, expect: 429 });
moderate("caps/full-named", NAMED, FULL);
capped("off", { max_rpm: 0 }, {}, 429);
capped("off-named", { max_rpm: 0 }, NAMED, 503);
capped("one-place-for-two-keys", { max_rpm: 5 }, {}, 200, {
	...KEYS,
	upstream: [wrong(500, "oops"), verdict],
});
