// outside/*: carriers the catalogue does not know. They have an id of their own, and are called at the base URL of their claim.
import {
	completion,
	dropBeforeHeaders,
	events,
	reply,
	stream,
} from "../lib/answers.mjs";
import { casesWith, HELLO, say, WEATHER } from "../lib/cases.mjs";
import {
	byHost,
	fail,
	failInside,
	speak,
	TOOL_CALLS,
} from "../lib/formats.mjs";
import {
	carrier,
	imported,
	managed,
	owned,
	withRows,
} from "../lib/listings.mjs";
import { FOUR, FOUR_PROVIDERS, models } from "../lib/providers.mjs";
import { REQUESTED } from "./refused.mjs";

const piece = (delta, finish_reason = null) => ({
	id: "chatcmpl-out",
	object: "chat.completion.chunk",
	created: 1_700_000_000,
	model: "flown",
	choices: [{ index: 0, delta, finish_reason }],
});
const { both, call, chat } = casesWith({
	env: "all",
	model: FOUR.id,
	tenant: "t02",
	upstream: speak(),
});
const [CHEAPEST, SECOND] = FOUR_PROVIDERS;
const AIR = "parity-cloud-air";
const SEA = "parity-cloud-sea";
const NEW = "parity-flown-model";
const LOW = { input_price: "0.00000001", output_price: "0.00000002" };
const HIGH = { input_price: "0.001", output_price: "0.002" };
const CHATS = { api_format: "openai-chat-completions" };
const PLAIN = { api_format: null };

const [table, usual] = imported(FOUR, CHEAPEST, {
	...LOW,
	external_id: "flown",
});
const listed = (provider, columns = {}, model = FOUR.id) => [
	table,
	{
		...usual,
		id: `parity-listing-${provider}-${model}-${columns.region ?? ""}`,
		provider_id: provider,
		model_id: model,
		...CHATS,
		...columns,
	},
];
const flown = (columns = {}) => [
	"model",
	{
		id: NEW,
		name: "Flown",
		family: "flown",
		description: "Only carriers have it.",
		aliases: "[]",
		output: JSON.stringify(["text"]),
		free: false,
		status: "active",
		stability: "stable",
		released_at: "2026-01-02 00:00:00",
		...columns,
	},
];
const AIR_KEY = await managed(AIR);
const SEA_KEY = await managed(SEA);
const air = [...carrier("air"), AIR_KEY];
const sea = [...carrier("sea"), SEA_KEY];
const named = (model = FOUR.id, provider = AIR) => ({
	model: `${provider}/${model}`,
});

// Names ------------------------------------------------------------------------------------------

const alone = [...air, flown(), listed(AIR, {}, NEW)];
both("outside/named", named(), withRows([...air, listed(AIR)]));
both("outside/bare", {}, withRows([...air, listed(AIR)]));
both("outside/dear", {}, withRows([...air, listed(AIR, HIGH)]));
both("outside/new", { model: NEW }, withRows(alone));
both("outside/new/named", named(NEW), withRows(alone));
chat("outside/new/elsewhere", named(NEW, CHEAPEST), withRows(alone));
chat("outside/new/unknown", named("no-such-model"), withRows(alone));
chat(
	"outside/new/no-such-carrier",
	named(NEW, "nobody-knows"),
	withRows(alone),
);
chat("outside/colon", named(`${FOUR.id}:`), withRows([...air, listed(AIR)]));
chat(
	"outside/colons",
	named(`${FOUR.id}:a:b`),
	withRows([...air, listed(AIR)]),
);
chat(
	"outside/unlisted",
	named(),
	withRows([...air, listed(AIR, { status: "inactive" })]),
);
chat(
	"outside/unlisted/bare",
	{},
	withRows([...air, listed(AIR, { status: "inactive" })]),
);
chat(
	"outside/expired",
	named(),
	withRows([...air, listed(AIR, { deactivated_at: "2026-01-05 00:00:00" })]),
);
for (const [name, columns] of Object.entries({
	revoked: { status: "revoked" },
	pending: { status: "pending" },
	"no-address": { custom_base_url: null },
	"empty-address": { custom_base_url: "" },
})) {
	const given = withRows([...carrier("air", columns), AIR_KEY, listed(AIR)]);
	chat(`outside/${name}`, named(), given);
	chat(`outside/${name}/bare`, {}, given);
}

// How it is called -------------------------------------------------------------------------------

for (const [name, custom_base_url] of Object.entries({
	bare: "https://air.example",
	slash: "https://air.example/",
	slashes: "https://air.example/v2//",
	whole: "https://air.example/api/chat/completions",
	"whole-slash": "https://air.example/api/chat/completions/",
	query: "https://air.example/api?tenant=1",
	port: "https://air.example:8443/x",
	plain: "http://air.example/x",
	local: "http://127.0.0.1:9/x",
	broken: "air.example",
})) {
	for (const [api, columns] of Object.entries({ chats: CHATS, plain: PLAIN })) {
		both(
			`outside/address/${name}/${api}`,
			named(),
			withRows([
				...carrier("air", { custom_base_url }),
				AIR_KEY,
				listed(AIR, columns),
			]),
		);
	}
}
// Nobody may have the gateway call its own network.
for (const [name, custom_base_url] of Object.entries({
	loopback: "http://127.0.0.1:9/x",
	name: "http://localhost:9/x",
	...REQUESTED,
})) {
	chat(`outside/guarded/${name}`, named(), {
		...withRows([...carrier("air", { custom_base_url }), AIR_KEY, listed(AIR)]),
		env: "guarded",
	});
}

const PICTURE = {
	type: "image_url",
	image_url: {
		url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	},
};
const ASKS = {
	sampled: {
		temperature: 1.7,
		top_p: 0.4,
		stop: ["x"],
		seed: 5,
		max_tokens: 50,
	},
	effort: { reasoning_effort: "high" },
	"no-effort": { reasoning_effort: "none" },
	tools: {
		tools: [WEATHER],
		tool_choice: "required",
		parallel_tool_calls: false,
	},
	search: { tools: [{ type: "web_search" }] },
	"forced-search": {
		tools: [{ type: "web_search" }],
		tool_choice: { type: "web_search" },
	},
	schema: {
		response_format: {
			type: "json_schema",
			json_schema: { name: "s", schema: { type: "object", properties: {} } },
		},
	},
	picture: say([{ type: "text", text: "What is this?" }, PICTURE]),
	cached: { prompt_cache_key: "k", prompt_cache_retention: "24h" },
	two: { n: 2 },
	flex: { service_tier: "flex" },
	"many-tokens": { max_tokens: 5000 },
	"max-price": { max_price: { input: 0.000001, output: 0.000001 } },
	roles: {
		messages: [
			{ role: "developer", content: "Be brief." },
			HELLO,
			{ role: "assistant", content: "Hi.", reasoning: "They greet." },
			HELLO,
		],
	},
};
const SAYS = {
	chats: {
		...CHATS,
		tools: true,
		vision: true,
		json_output_schema: true,
		max_output: 1000,
	},
	plain: { ...PLAIN, tools: true, vision: true, json_output_schema: true },
	thinks: {
		...PLAIN,
		reasoning: true,
		reasoning_efforts: JSON.stringify(["low", "high"]),
		supported_parameters: JSON.stringify([
			"temperature",
			"tools",
			"reasoning_effort",
		]),
		supports_developer_role: false,
	},
	searches: {
		...CHATS,
		tools: true,
		web_search: true,
		web_search_format: "web_search_tool",
	},
	little: {
		...CHATS,
		tools: false,
		vision: false,
		json_output_schema: false,
		streaming: true,
		supported_tool_choices: JSON.stringify(["auto"]),
		max_temperature: 1,
	},
};
for (const [row, columns] of Object.entries(SAYS)) {
	const given = withRows([...air, listed(AIR, columns)]);
	for (const [name, body] of Object.entries(ASKS)) {
		chat(`outside/${row}/${name}`, { ...body, ...named() }, given);
	}
	both(
		`outside/${row}/answers-tools`,
		{ tools: [WEATHER], ...named() },
		{
			...given,
			upstream: speak({ toolCalls: TOOL_CALLS }),
		},
	);
}
// Searches in a declared form are billed when the answer shows one, if only by a prompt longer than what was asked.
const SEARCHES = withRows([
	...air,
	listed(AIR, { ...SAYS.searches, web_search_price: "0.01" }),
]);
const usageOf = (more) => ({
	prompt_tokens: 9,
	completion_tokens: 7,
	total_tokens: 16,
	...more,
});
const CITED = {
	annotations: [
		{
			type: "url_citation",
			url_citation: { url: "https://a.example", title: "A" },
		},
	],
};
for (const [name, answer] of Object.entries({
	nothing: { usage: usageOf() },
	"long-prompt": {
		usage: usageOf({ prompt_tokens: 60_000, total_tokens: 60_007 }),
	},
	counted: { usage: usageOf({ server_tool_use: { web_search_requests: 3 } }) },
	queries: { usage: usageOf({ num_search_queries: 2 }) },
	cited: { usage: usageOf(), ...CITED },
})) {
	for (const [wish, body] of Object.entries({
		offered: ASKS.search,
		forced: ASKS["forced-search"],
		picture: { ...ASKS.search, ...ASKS.picture },
		none: {},
	})) {
		const { usage, ...message } = answer;
		chat(
			`outside/evidence/${name}/${wish}`,
			{ ...body, ...named() },
			{
				...SEARCHES,
				upstream: reply(completion({ usage, message })),
			},
		);
		chat(
			`outside/evidence/${name}/${wish}-stream`,
			{ ...body, ...named(), stream: true },
			{
				...SEARCHES,
				upstream: stream(
					events([
						piece({ role: "assistant", content: "Found.", ...message }),
						piece({}, "stop"),
						{ ...piece({}), choices: [], usage },
					]),
				),
			},
		);
	}
}
chat(
	"outside/never-streams",
	{ ...named(), stream: true },
	withRows([...air, listed(AIR, { streaming: false })]),
);

const placed = [
	...air,
	listed(AIR),
	listed(AIR, { ...HIGH, region: "au" }),
	listed(AIR, { ...LOW, region: "eu-central-1" }),
];
for (const [name, body] of Object.entries({
	bare: {},
	named: named(),
	au: named(`${FOUR.id}:au`),
	unknown: named(`${FOUR.id}:moon`),
	elsewhere: named(`${FOUR.id}:au`, CHEAPEST),
})) {
	both(`outside/regions/${name}`, body, withRows(placed));
}

// Whose key --------------------------------------------------------------------------------------

chat("outside/no-key", named(), withRows([...carrier("air"), listed(AIR)]));
chat("outside/no-key/bare", {}, withRows([...carrier("air"), listed(AIR)]));
chat(
	"outside/no-key/new",
	{ model: NEW },
	withRows([...carrier("air"), flown(), listed(AIR, {}, NEW)]),
);
for (const tenant of ["hybrid", "apikeysmode"]) {
	const with_key = async (columns) => [
		...carrier("air"),
		listed(AIR),
		await owned(tenant, AIR, columns),
	];
	both(`outside/own-key/${tenant}`, named(), {
		tenant,
		...withRows(await with_key()),
	});
	chat(
		`outside/own-key/${tenant}/bare`,
		{},
		{ tenant, ...withRows(await with_key()) },
	);
	chat(`outside/own-key/${tenant}/address`, named(), {
		tenant,
		...withRows(await with_key({ base_url: "https://own.example/there" })),
	});
	chat(`outside/own-key/${tenant}/fails`, named(), {
		tenant,
		...withRows([...(await with_key()), AIR_KEY]),
		upstream: [fail(401), speak()],
	});
	both(`outside/own-key/${tenant}/none`, named(), {
		tenant,
		...withRows([...air, listed(AIR)]),
	});
}
for (const [name, columns] of Object.entries({
	region: { region: "au" },
	models: { allowed_models: ["another"] },
	address: {
		base_url: "https://managed.example",
		config: JSON.stringify({ baseUrl: "https://config.example" }),
	},
	capped: { max_rpm: 0 },
	turns: { selection_strategy: "round_robin" },
})) {
	const given = withRows([
		...carrier("air"),
		await managed(AIR, columns),
		listed(AIR),
		listed(AIR, { region: "au" }),
	]);
	chat(`outside/key/${name}`, named(), given);
	chat(`outside/key/${name}/au`, named(`${FOUR.id}:au`), given);
}

// Who may, and what it costs ---------------------------------------------------------------------

for (const tenant of [
	...[
		"t03",
		"iamprovider",
		"iamdeny",
		"enterprise",
		"dev_hybrid",
		"noretention",
	],
	...["policy_nobody", "policy_gdpr", "policy_soc2_two", "policy_own_keys"],
]) {
	chat(`outside/tenant/${tenant}`, named(), {
		tenant,
		...withRows([...air, listed(AIR)]),
	});
	chat(
		`outside/tenant/${tenant}/bare`,
		{},
		{ tenant, ...withRows([...air, listed(AIR)]) },
	);
}
const priced = [...air, listed(AIR, { ...HIGH, request_price: "0.001" })];
for (const [name, row] of Object.entries({
	discount: [
		"discount",
		{ id: "parity-outside-discount", provider: AIR, discount_percent: "0.35" },
	],
	limit: [
		"rate_limit",
		{ id: "parity-outside-limit", provider: AIR, model: FOUR.id, max_rpm: 0 },
	],
})) {
	both(`outside/${name}`, named(), withRows([...priced, row]));
}
both("outside/free", named(NEW), {
	...withRows([
		...air,
		flown({ free: true }),
		listed(AIR, { input_price: "0", output_price: "0" }, NEW),
	]),
});
both("outside/in-the-eu", named(), {
	env: "europe",
	...withRows([...air, listed(AIR)]),
});
chat(
	"outside/in-the-eu/bare",
	{},
	{ env: "europe", ...withRows([...air, listed(AIR)]) },
);

// When it fails ----------------------------------------------------------------------------------

const two = [
	...air,
	...sea,
	flown(),
	listed(AIR, {}, NEW),
	listed(SEA, HIGH, NEW),
];
for (const [name, first] of Object.entries({
	429: fail(429),
	500: fail(500),
	400: fail(400),
	401: fail(401),
	dropped: dropBeforeHeaders(),
})) {
	const upstream = byHost({ "air.example": first }, speak());
	both(`outside/fails/${name}`, { model: NEW }, { ...withRows(two), upstream });
	chat(`outside/fails/${name}/named`, named(NEW), {
		...withRows(two),
		upstream,
	});
	chat(
		`outside/fails/${name}/alone`,
		{ model: NEW },
		{ ...withRows(alone), upstream },
	);
	both(
		`outside/fails/${name}/beside`,
		{},
		{
			...withRows([...air, listed(AIR)]),
			upstream,
		},
	);
}
chat(
	"outside/fails/everywhere",
	{ model: NEW },
	{ ...withRows(two), upstream: fail(500) },
);
chat(
	"outside/fails/inside",
	{ model: NEW, stream: true },
	{
		...withRows(two),
		upstream: [failInside(500), speak()],
	},
);
chat(
	"outside/takes-over",
	{},
	{
		...withRows([...air, listed(AIR, { ...LOW, stability: "unstable" })]),
		upstream: [fail(500), speak()],
	},
);
chat(
	"outside/no-fallback",
	{ model: NEW },
	{
		...withRows(two),
		headers: { "x-no-fallback": "true" },
		upstream: byHost({ "air.example": fail(500) }, speak()),
	},
);
const KEYS = [
	...carrier("air"),
	AIR_KEY,
	["provider_key", { ...(await managed(`${AIR}-other`))[1], provider: AIR }],
	listed(AIR),
];
both("outside/fails/other-key", named(), {
	...withRows(KEYS),
	upstream: [fail(401), speak()],
});

// Other endpoints and several models -------------------------------------------------------------

const DOORS = {
	messages: ["/v1/messages", { max_tokens: 100, messages: [HELLO] }],
	responses: ["/v1/responses", { input: "Hello" }],
};
for (const [door, [path, asked]] of Object.entries(DOORS)) {
	for (const streams of [false, true]) {
		for (const [name, body, rows, upstream] of [
			["named", named(), [...air, listed(AIR)]],
			["plain", named(), [...air, listed(AIR, PLAIN)]],
			["new", { model: NEW }, alone],
			[
				"fails",
				{ model: NEW },
				two,
				byHost({ "air.example": fail(500) }, speak()),
			],
			[
				"gone",
				named(),
				[...carrier("air", { status: "revoked" }), listed(AIR)],
			],
		]) {
			call(`outside/${door}/${name}${streams ? "-stream" : ""}`, {
				path,
				body: { ...asked, ...body, stream: streams },
				...withRows(rows),
				...(upstream && { upstream }),
			});
		}
	}
}
for (const [name, models] of Object.entries({
	first: [`${AIR}/${NEW}`, FOUR.id],
	last: [`${SECOND}/${FOUR.id}`, NEW],
	both: [`${AIR}/${NEW}`, `${SEA}/${NEW}`],
	"own-provider-last": [NEW, "nobody-knows/x"],
})) {
	for (const [state, upstream] of [
		["answers", speak()],
		["moves-on", [fail(500), speak()]],
	]) {
		both(
			`outside/chain/${name}/${state}`,
			{ model: undefined, models },
			{
				...withRows(two),
				upstream,
			},
		);
	}
}

// An own provider with the name of a carrier that lists nothing of the model, when others do. ------

for (const tenant of ["apikeysmode", "hybrid", "t02"]) {
	const beside = withRows([...air, ...sea, listed(SEA)]);
	both(`outside/lists-nothing/${tenant}`, named(), { tenant, ...beside });
	chat(`outside/lists-nothing/${tenant}/colon`, named(`${FOUR.id}:au`), {
		tenant,
		...beside,
	});
}
for (const tenant of ["hybrid", "apikeysmode"]) {
	const key = await owned(tenant, "custom", {
		name: AIR,
		base_url: "https://own.example/there",
	});
	for (const [name, rows] of Object.entries({
		nothing: [...air, key],
		others: [...air, ...sea, listed(SEA), key],
		catalogue: [...air, imported(FOUR, SECOND), key],
		itself: [...air, listed(AIR), key],
		withdrawn: [...air, listed(AIR, { status: "inactive" }), key],
	})) {
		both(`outside/own-provider/${tenant}/${name}`, named(), {
			tenant,
			...withRows(rows),
		});
		chat(`outside/own-provider/${tenant}/${name}/fails`, named(), {
			tenant,
			...withRows(rows),
			upstream: [fail(500), speak()],
		});
	}
}
// Whom rules, policies and prices leave beside it.
const BESIDE = [
	...air,
	...sea,
	listed(SEA, HIGH),
	imported(FOUR, CHEAPEST),
	imported(FOUR, SECOND, { deactivated_at: "2026-01-01 00:00:00" }),
];
for (const tenant of [
	"apikeysmode",
	"rival_restricted",
	"rival_restricted_to_own",
	"rival_limited",
	"rival_nobody",
	"policy_own_keys",
	"policy_hybrid",
	"policy_broke",
	"policy_attested",
	"policy_attested_abroad",
	"policy_unattested",
	"policy_custom_blocked",
]) {
	const key = await owned(tenant, "custom", {
		name: AIR,
		base_url: "https://own.example/there",
	});
	const entry = (columns) => [
		"custom_model",
		{
			id: `parity-own-${tenant}`,
			provider_key_id: key[1].id,
			organization_id: key[1].organization_id,
			model_name: FOUR.id,
			...columns,
		},
	];
	const limit = { max_price: { input: 0.000001, output: 0.000001 } };
	const given = {
		plain: [[], {}],
		priced: [[entry(LOW)], {}],
		limited: [[entry(LOW)], limit],
		"limited-unknown": [[], limit],
		"limited-dear": [[entry(HIGH)], limit],
		unable: [[entry({ ...LOW, tools: false })], { tools: [WEATHER] }],
	};
	for (const [name, [rows, body]] of Object.entries(given)) {
		if (tenant !== "apikeysmode" && !["plain", "limited"].includes(name))
			continue;
		chat(
			`outside/beside/${tenant}/${name}`,
			{ ...named(), ...body },
			{
				tenant,
				...withRows([...BESIDE, key, ...rows]),
			},
		);
	}
}
// A listing that draws makes it a request for pictures.
for (const maker of ["openai", "xai", "bytedance", "zai"]) {
	const DRAWS = models.find(({ providers }) =>
		providers.some(
			(one) =>
				one.providerId === maker && one.imageGenerations && !one.deactivatedAt,
		),
	);
	for (const tenant of ["apikeysmode", "policy_coding"]) {
		chat(`outside/beside/${tenant}/draws/${maker}`, named(DRAWS.id), {
			tenant,
			...withRows([
				...air,
				imported(DRAWS, maker),
				await owned(tenant, "custom", {
					name: AIR,
					base_url: "https://own.example/there",
				}),
			]),
		});
	}
}
