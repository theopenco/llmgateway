// single/*: POST /v1/rerank, /v1/ocr and /v1/search with every provider, who pays, and every way they can end.
import { dropBeforeHeaders, reply, silence } from "../lib/answers.mjs";
import { casesWith } from "../lib/cases.mjs";
import { ciphertextOf, hashToken, orgId, upsert } from "../lib/seed.mjs";

const { call } = casesWith({ env: "all" });
const eu = casesWith({ env: "eu" });

const DOCUMENTS = ["Paris 😀", "Berlin", "Madrid"];
const PDF = { type: "document_url", document_url: "https://example.com/a.pdf" };
const cohere = {
	id: "rr-1",
	results: [
		{ index: 1, relevance_score: 0.9, document: { text: "Berlin" } },
		{ index: 0, relevance_score: 1e-7 },
	],
	meta: { billed_units: { input_tokens: 41 } },
};
const HEADERS = { "x-request-id": "req_parity1" };

/** What each endpoint is asked and a good answer to it. */
const APIS = {
	rerank: {
		body: {
			model: "qwen3-reranker-0.6b",
			query: "capital of France",
			documents: DOCUMENTS,
		},
		answer: { scores: [0.1, 0.99999994, 0.5], input_tokens: 23 },
	},
	ocr: {
		body: { model: "mistral-ocr-latest", document: PDF },
		answer: {
			pages: [{ index: 0, markdown: "# Zoë 😀", images: [], dimensions: null }],
			model: "upstream-name",
			usage_info: { pages_processed: 3, doc_size_bytes: null },
		},
	},
	search: {
		body: { query: "Zoë 😀 news" },
		answer: {
			id: "s-1",
			results: [
				{ title: "a", url: "https://example.com", snippet: "b", date: null },
			],
			server_time: null,
		},
	},
};
const good = (api) => reply(APIS[api].answer, { headers: HEADERS });
const wrong = (status, error, headers = {}) =>
	reply(error, { status, headers: { ...HEADERS, ...headers } });

function send(api, name, body = {}, options = {}, by = call) {
	by(`single/${api}/${name}`, {
		path: `/v1/${api}`,
		body: typeof body === "string" ? body : { ...APIS[api].body, ...body },
		upstream: good(api),
		...options,
	});
}
const everywhere = (name, body, options) => {
	for (const api of Object.keys(APIS)) {
		send(
			api,
			name,
			body,
			typeof options === "function" ? options(api) : options,
		);
	}
};

// Refused before anybody is asked ---------------------------------------------------------------

const refused = (name, body, expect, more = {}) =>
	everywhere(`refused/${name}`, body, { expect, upstream: silence(), ...more });
refused("not-an-object", "[1]", 400);
refused("no-json", "{", 400);
refused("empty", "", 400);
refused("empty-object", "{}", 400);
refused("content-type", {}, 415, { headers: { "Content-Type": "text/plain" } });
refused("no-such-model", { model: "nobody-9" }, 400);
refused("half-a-character", { model: "nobody-\ud83d" }, 400);
refused("chat-model", { model: "gpt-4o-mini" }, 400);
refused("other-provider", { model: "groq/rerank-v1" }, 400);
refused("identifier", { safety_identifier: "x".repeat(129) }, 400);
refused("no-key", {}, 401, { headers: { Authorization: null } });
refused("unknown-key", {}, 401, {
	headers: { Authorization: "Bearer nobody" },
});
refused("source", {}, 400, { headers: { "x-source": "not a source!" } });
// What is looked at first differs from endpoint to endpoint.
refused("source-and-key", {}, undefined, {
	headers: { "x-source": "not a source!", Authorization: null },
});
refused("source-and-model", { model: "nobody-9" }, 400, {
	headers: { "x-source": "not a source!" },
});
refused("model-and-project", { model: "nobody-9" }, undefined, {
	tenant: "projectdeleted",
});
refused("model-and-key", { model: "nobody-9" }, 401, {
	headers: { Authorization: null },
});
send(
	"rerank",
	"refused/fields",
	{ query: "", documents: [], top_n: 0 },
	{ expect: 400 },
);
send(
	"ocr",
	"refused/fields",
	{ document: { type: "file" }, pages: [1.5] },
	{ expect: 400 },
);
send(
	"search",
	"refused/fields",
	{ query: [], max_results: 51, search_after_date_filter: "2026-01-02" },
	{ expect: 400 },
);
send("search", "refused/people", { search_type: "people" }, { expect: 400 });
send(
	"search",
	"refused/people-no-key",
	{ search_type: "people" },
	{
		expect: 400,
		headers: { Authorization: null },
	},
);
send(
	"search",
	"refused/conflict",
	{ search_type: "fast", model: "perplexity-search" },
	{ expect: 400 },
);

// Every provider ---------------------------------------------------------------------------------

for (const [name, model, answer] of [
	["deepinfra", "deepinfra/qwen3-reranker-0.6b", APIS.rerank.answer],
	[
		"logits",
		"nemotron-3.5-rerank-8b",
		{ scores: [-5.0625, 3.21875, 0.3], input_tokens: 9 },
	],
	["bedrock", "rerank-v1", cohere],
	["bedrock-region", "aws-bedrock/rerank-v1:us-west-2", cohere],
	["cohere", "rerank-v5.0-pro", cohere],
	[
		"prime-intellect",
		"prime-intellect/qwen3-reranker-0.6b",
		{ results: cohere.results, usage: { total_tokens: 17 } },
	],
]) {
	const options = {
		upstream: reply(answer, { headers: HEADERS }),
		expect: 200,
	};
	send("rerank", `good/${name}`, { model }, options);
	send(
		"rerank",
		`good/${name}-more`,
		{
			model,
			top_n: 2,
			return_documents: true,
			max_chunks_per_doc: 3,
			user: "me",
			other: 1,
		},
		options,
	);
}
send(
	"rerank",
	"good/not-counted",
	{},
	{ upstream: reply({ scores: [1, 1, 1] }), expect: 200 },
);
send(
	"rerank",
	"good/many",
	{ documents: Array(120).fill("Rome"), model: "rerank-v1" },
	{
		upstream: reply(cohere),
		expect: 200,
	},
);
send(
	"ocr",
	"good/provider",
	{ model: "mistral/mistral-ocr-latest" },
	{ expect: 200 },
);
send("ocr", "good/image", {
	document: { type: "image_url", image_url: "https://example.com/a.png" },
});
send("ocr", "good/inline", {
	document: {
		type: "image_url",
		image_url: { url: "data:image/png;base64,AAAA", detail: "low" },
	},
	...{ id: "x", pages: [0, 2], include_image_base64: true, user: "me" },
});
for (const [name, answer] of [
	["not-counted", { pages: [] }],
	["text", "plain words 😀"],
	["empty", ""],
	["list", [1, 2]],
	["error-in-200", { error: { message: "no", code: 429 } }],
]) {
	send("ocr", `good/${name}`, {}, { upstream: reply(answer), expect: 200 });
}
for (const [name, body] of Object.entries({
	provider: { model: "perplexity/perplexity-search" },
	fast: { search_type: "fast" },
	web: { search_type: "web" },
	auto: { model: "auto" },
	"auto-web": { model: "llmgateway/auto", search_type: "web" },
	many: { query: ["a", "b"], max_results: 5, country: "US", user: "me" },
	filters: {
		search_domain_filter: ["-a.com"],
		search_recency_filter: "week",
		last_updated_after_filter: "1/2/2026",
	},
})) {
	send("search", `good/${name}`, body, { expect: 200 });
}
everywhere("good/plain", {}, { expect: 200 });
everywhere(
	"good/own-headers",
	{},
	{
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

for (const [name, status, error] of [
	["bad-request", 400, { message: "Too many documents" }],
	["bad-request-text", 400, "Too many documents"],
	["bad-key", 401, { error: { message: "Incorrect API key" } }],
	["forbidden", 403, { message: "no access" }],
	["no-funds", 402, { error: { message: "Payment required" } }],
	["limit", 429, { error: { message: "Slow down" } }],
	["broken", 500, "oops"],
	["overloaded", 503, { error: { message: "Overloaded" } }],
	["gone", 404, ""],
	["empty", 422, ""],
	["list", 422, [1, 2]],
	["number", 422, "5"],
]) {
	everywhere(
		`failed/${name}`,
		{},
		{
			upstream: wrong(status, error),
			poisons: [401, 402, 403].includes(status),
		},
	);
}
everywhere(
	"failed/retry-after",
	{},
	{ upstream: wrong(429, "slow", { "retry-after": "7" }) },
);
everywhere(
	"failed/redirect",
	{},
	{
		upstream: wrong(302, "", { location: "https://elsewhere.example/" }),
	},
);
everywhere(
	"failed/no-connection",
	{},
	{ upstream: dropBeforeHeaders(), expect: 502 },
);
everywhere("failed/timeout", {}, { upstream: silence(), expect: 504 });
everywhere("failed/cut-off", {}, (api) => ({
	upstream: reply(APIS[api].answer, { cutAt: 9 }),
	expect: 502,
}));
everywhere(
	"failed/error-cut-off",
	{},
	{
		upstream: reply("something is broken", { status: 500, cutAt: 9 }),
	},
);
for (const [name, answer] of [
	["no-json", "<html></html>"],
	["empty-answer", ""],
	["not-asked-for", { results: [{ index: "0" }], scores: [1] }],
	["error-in-200", { error: { message: "no", code: 429 } }],
	["request-error-in-200", { error: { type: "invalid_request_error" } }],
]) {
	for (const api of ["rerank", "search"]) {
		send(api, `failed/${name}`, {}, { upstream: reply(answer) });
	}
}

const KEYS = { env: "keys", poisons: true };
everywhere("keys/second", {}, (api) => ({
	...{ ...KEYS, expect: 200 },
	upstream: [wrong(500, "oops"), good(api)],
}));
everywhere("keys/second-after-401", {}, (api) => ({
	...{ ...KEYS, expect: 200 },
	upstream: [wrong(401, "no"), good(api)],
}));
everywhere("keys/second-after-no-connection", {}, (api) => ({
	...{ ...KEYS, expect: 200 },
	upstream: [dropBeforeHeaders(), good(api)],
}));
everywhere(
	"keys/both-fail",
	{},
	{ ...KEYS, upstream: wrong(500, "oops"), expect: 500 },
);
everywhere("keys/no-second-try", {}, (api) => ({
	...{ ...KEYS, expect: 400 },
	upstream: [wrong(400, { error: { message: "bad" } }), good(api)],
}));
everywhere(
	"left/waiting",
	{},
	{ upstream: silence(), hangUpAfter: { ms: 900 }, settleMs: 700 },
);
// Gone while keys and budgets are read: OCR does not notice.
everywhere(
	"left/before",
	{},
	{ hangUpAfter: { ms: 0 }, settleMs: 700, coldOnly: true },
);

// Who pays ----------------------------------------------------------------------------------------

for (const tenant of [
	...["nocredits", "lowcredits", "apikeysmode", "hybrid", "noretention"],
	...["dev_fresh", "dev_ended_empty", "dev_spent", "dev_hybrid_spent"],
	...["chat_plus", "chat_spent", "enterprise", "keyoff", "keydeleted"],
	...["keyexpired", "orgoff", "orgdeleted", "projectoff", "projectdeleted"],
	...["keylimit", "iamallow", "projectspent", "memberspent", "outsider"],
	...["single_own", "single_hybrid", "single_address", "single_not_this_model"],
	...[
		"single_this_model",
		"single_capped",
		"single_odd_mode",
		"single_retains",
	],
]) {
	everywhere(`pays/${tenant}`, {}, { tenant });
}
send(
	"rerank",
	"pays/own-bedrock",
	{ model: "rerank-v1" },
	{
		tenant: "single_own",
		upstream: reply(cohere),
	},
);
send(
	"rerank",
	"pays/own-address-cohere",
	{ model: "rerank-v5.0-pro" },
	{
		tenant: "single_address",
		upstream: reply(cohere),
	},
);
everywhere(
	"pays/own-key-capped",
	{},
	{ tenant: "single_capped", warmUp: 1, coldOnly: true },
);
everywhere("pays/own-second-key", {}, (api) => ({
	...{ tenant: "single_two", poisons: true, expect: 200 },
	upstream: [wrong(401, "no"), good(api)],
}));
everywhere(
	"pays/own-key-refused",
	{},
	{
		...{ tenant: "single_own", poisons: true },
		upstream: wrong(401, { error: { message: "Bad key" } }),
	},
);
everywhere(
	"pays/own-no-connection",
	{},
	{
		...{ tenant: "single_own", poisons: true },
		upstream: dropBeforeHeaders(),
	},
);

// Keys of the platform in the database ------------------------------------------------------------

const clean = async (_, database) =>
	await database.query(
		"delete from provider_key where id like 'parity-managed-single-%'",
	);
const managed = (secrets) => ({
	poisons: true,
	after: clean,
	before: async (_, database) => {
		for (const [index, provider] of [
			"deepinfra",
			"mistral",
			"perplexity",
		].entries()) {
			for (const [turn, secret] of secrets.entries()) {
				await database.query(
					upsert("provider_key", {
						id: `parity-managed-single-${index}${turn}`,
						...{ provider, managed: true, token_masked: "sk-parity-•••••" },
						token_hash: `hash-parity-managed-single-${index}${turn}`,
						token_ciphertext: await ciphertextOf(
							`parity-managed-single-${index}${turn}`,
							secret,
						),
						sort_order: turn,
						...{
							created_at: "2026-01-02 03:00:00",
							updated_at: "2026-01-02 03:00:00",
						},
					}),
				);
			}
		}
	},
});
everywhere("managed/one", {}, { ...managed([undefined]), expect: 200 });
everywhere("managed/second", {}, (api) => ({
	...managed([undefined, undefined]),
	expect: 200,
	upstream: [wrong(500, "oops"), good(api)],
}));
// Two rows with one secret: OCR takes them for the same key.
everywhere("managed/same-secret", {}, (api) => ({
	...managed(["sk-shared", "sk-shared"]),
	upstream: [wrong(500, "oops"), good(api)],
}));

// End users ---------------------------------------------------------------------------------------

const USERS = "single_users";
const stamps = {
	created_at: "2026-01-02 03:00:00",
	updated_at: "2026-01-02 03:00:00",
};
const owner = {
	project_id: `parity-project-${USERS}`,
	organization_id: orgId(USERS),
};
const ROWS = ["end_user_session", "api_key", "wallet", "end_customer"];
const forget = async (_, database) => {
	for (const table of ROWS) {
		await database.query(
			`delete from "${table}" where id = 'parity-single-user'`,
		);
	}
};
for (const [name, wallet, session] of [
	["pays", {}],
	["poor", { balance: "0" }],
	["test", { mode: "test" }],
	["late", {}, { expires_at: "2026-01-02 03:00:00" }],
]) {
	everywhere(
		`users/${name}`,
		{},
		{
			tenant: USERS,
			headers: { Authorization: "Bearer es_parity-single" },
			after: forget,
			before: async (_, database) => {
				const id = "parity-single-user";
				for (const [table, row] of [
					["end_customer", { external_id: "someone", ...owner }],
					[
						"wallet",
						{ end_customer_id: id, balance: "7.25", ...owner, ...wallet },
					],
					[
						"api_key",
						{
							...{
								project_id: owner.project_id,
								created_by: `parity-user-${USERS}`,
							},
							...{
								description: "end users",
								token_hash: "parity-single-users",
								token_masked: "none",
							},
							...{ key_type: "end_user_customer", end_customer_wallet_id: id },
						},
					],
					[
						"end_user_session",
						{
							...{
								token_hash: hashToken("es_parity-single"),
								expires_at: "2036-01-02 03:00:00",
							},
							...{
								end_customer_id: id,
								wallet_id: id,
								created_by: `parity-user-${USERS}`,
							},
							...owner,
							...session,
						},
					],
				]) {
					await database.query(upsert(table, { id, ...stamps, ...row }));
				}
			},
		},
	);
}

// The gateway of the EU ---------------------------------------------------------------------------

for (const [name, api, model] of [
	["cohere", "rerank", "rerank-v5.0-pro"],
	["bedrock", "rerank", "rerank-v1"],
	["mistral", "ocr", "mistral-ocr-latest"],
	["nobody", "rerank", "nobody"],
]) {
	send(api, `eu/${name}`, { model }, { env: "eu" }, eu.call);
}
send("search", "eu/perplexity", {}, { env: "eu" }, eu.call);
