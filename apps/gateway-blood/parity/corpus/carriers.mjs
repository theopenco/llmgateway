// carriers/*: listings of carriers in the place of the catalogue's deployments.
import { casesWith, HELLO, say, WEATHER } from "../lib/cases.mjs";
import { fail, speak } from "../lib/formats.mjs";
import { imported, managed as managedKey, withRows } from "../lib/listings.mjs";
import {
	aliases,
	FOUR,
	FOUR_PROVIDERS,
	models,
	NICKNAMED,
	regionalRoutes,
	textModels,
} from "../lib/providers.mjs";
import { PREMIUM } from "./plans.mjs";

const { both, chat } = casesWith({
	env: "all",
	model: FOUR.id,
	tenant: "t02",
	upstream: speak(),
});
const [CHEAPEST, SECOND, THIRD, DEAREST] = FOUR_PROVIDERS;
const LOW = { input_price: "0.00000001", output_price: "0.00000002" };
const HIGH = { input_price: "0.001", output_price: "0.002" };
const four = (provider, columns) => imported(FOUR, provider, columns);
const pinned = (provider, id = FOUR.id) => ({ model: `${provider}/${id}` });

// Who serves -------------------------------------------------------------------------------------

const OFFERS = {
	same: [four(SECOND)],
	cheap: [four(DEAREST, LOW)],
	dear: [four(CHEAPEST, HIGH)],
	renamed: [four(DEAREST, { ...LOW, external_id: "their-name" })],
	free: [four(DEAREST, { input_price: "0", output_price: "0" })],
	unpriced: [four(DEAREST, { input_price: null, output_price: null })],
	"per-request": [four(DEAREST, { ...LOW, request_price: "0.001" })],
	cached: [four(DEAREST, { ...LOW, cached_input_price: "0.000000001" })],
	unstable: [four(DEAREST, { ...LOW, stability: "unstable" })],
	withdrawn: [four(CHEAPEST, { status: "inactive" })],
	drafted: [four(CHEAPEST, { status: "draft" })],
	"other-source": [four(CHEAPEST, { ...HIGH, source: "catalogue" })],
	expired: [four(CHEAPEST, { ...LOW, deactivated_at: "2026-01-05 00:00:00" })],
	expiring: [four(DEAREST, { ...LOW, deactivated_at: "2090-01-05 00:00:00" })],
	deprecated: [four(DEAREST, { ...LOW, deprecated_at: "2026-01-05 00:00:00" })],
	two: [four(SECOND, LOW), four(THIRD, HIGH)],
	"one-left": [CHEAPEST, SECOND, THIRD].map((id) =>
		four(id, { status: "inactive" }),
	),
	"none-left": FOUR_PROVIDERS.map((id) => four(id, { status: "inactive" })),
	"all-expired": FOUR_PROVIDERS.map((id) =>
		four(id, { deactivated_at: "2026-01-05 00:00:00" }),
	),
};
for (const [name, rows] of Object.entries(OFFERS)) {
	const given = withRows(rows);
	both(`carriers/who/${name}`, {}, given);
	const [[, { provider_id: provider }]] = rows;
	chat(`carriers/who/${name}/pinned`, pinned(provider), given);
	chat(
		`carriers/who/${name}/other`,
		pinned(FOUR_PROVIDERS.find((id) => id !== provider)),
		given,
	);
}
for (const tenant of ["byok", "hybrid", "t03", "dev_hybrid"]) {
	both(
		`carriers/who/cheap/${tenant}`,
		{},
		{ tenant, ...withRows(OFFERS.cheap) },
	);
}

// What is asked of it ----------------------------------------------------------------------------

const PICTURE = {
	type: "image_url",
	image_url: {
		url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	},
};
const LESS = {
	...LOW,
	tools: false,
	json_output: false,
	json_output_schema: false,
	vision: false,
	context_size: 2000,
	max_output: 500,
	supports_assistant_prefill: false,
};
const ASKS = {
	tools: { tools: [WEATHER] },
	json: { response_format: { type: "json_object" } },
	schema: {
		response_format: {
			type: "json_schema",
			json_schema: { name: "s", schema: { type: "object", properties: {} } },
		},
	},
	picture: say([{ type: "text", text: "What is this?" }, PICTURE]),
	"many-tokens": { max_tokens: 5000 },
	"long-prompt": say("Tell me about ".repeat(3000)),
	prefill: { messages: [HELLO, { role: "assistant", content: "Hello" }] },
	effort: { reasoning_effort: "high" },
	"max-price": { max_price: { prompt: 0.02, completion: 0.03 } },
	cheapest: { routing: "price" },
};
for (const [name, body] of Object.entries(ASKS)) {
	const able = withRows([four(DEAREST, LOW)]);
	const unable = withRows([four(DEAREST, LESS)]);
	both(`carriers/able/${name}`, body, able);
	chat(`carriers/unable/${name}`, body, unable);
	chat(
		`carriers/unable/${name}/pinned`,
		{ ...body, ...pinned(DEAREST) },
		unable,
	);
}
for (const tool_choice of [
	"none",
	"required",
	{ type: "function", function: { name: WEATHER.function.name } },
]) {
	const name = typeof tool_choice === "string" ? tool_choice : "function";
	const body = { tools: [WEATHER], tool_choice };
	const rows = [
		four(DEAREST, {
			...LOW,
			supported_tool_choices: JSON.stringify(["auto", "none"]),
		}),
	];
	chat(`carriers/choice/${name}`, body, withRows(rows));
	chat(
		`carriers/choice/${name}/pinned`,
		{ ...body, ...pinned(DEAREST) },
		withRows(rows),
	);
}
const DEVELOPER = {
	messages: [{ role: "developer", content: "Be brief." }, HELLO],
};
chat(
	"carriers/no-developer",
	{ ...DEVELOPER, ...pinned(DEAREST) },
	withRows([four(DEAREST, { ...LOW, supports_developer_role: false })]),
);
chat(
	"carriers/less-heat",
	{ temperature: 1.5, ...pinned(DEAREST) },
	withRows([four(DEAREST, { ...LOW, max_temperature: 0.7 })]),
);

// Listings that change how a request is worded, or are of a provider the catalogue does not have for the model. Whether they
// are chosen or not, what they can do and cost decides who is.
const STRANGE = {
	"other-efforts": { reasoning_efforts: JSON.stringify(["low"]) },
	"no-efforts": { reasoning_efforts: null },
	"no-reasoning": { reasoning: false },
	"few-parameters": { supported_parameters: JSON.stringify(["max_tokens"]) },
	"other-api": { api_format: "openai-chat-completions" },
};
for (const [name, columns] of Object.entries(STRANGE)) {
	for (const [price, cost] of [
		["cheap", LOW],
		["dear", HIGH],
	]) {
		const given = withRows([four(DEAREST, { ...cost, ...columns })]);
		chat(`carriers/strange/${name}/${price}`, {}, given);
		chat(
			`carriers/strange/${name}/${price}/effort`,
			{ reasoning_effort: "high" },
			given,
		);
	}
	chat(
		`carriers/strange/${name}/beside`,
		pinned(CHEAPEST),
		withRows([four(DEAREST, { ...LOW, ...columns })]),
	);
}
const [stranger] = models
	.flatMap(({ providers }) => providers)
	.filter(
		({ providerId, apiFormat, regions: some }) =>
			!some &&
			apiFormat === undefined &&
			providerId !== "llmgateway" &&
			!FOUR_PROVIDERS.includes(providerId),
	);
const [table, usual] = four(CHEAPEST, LOW);
const added = withRows([
	[
		table,
		{
			...usual,
			id: "parity-listing-stranger",
			provider_id: stranger.providerId,
			api_format: "openai-chat-completions",
		},
	],
]);
chat("carriers/strange/new-provider", {}, added);
chat(
	"carriers/strange/new-provider/pinned",
	pinned(stranger.providerId),
	added,
);
chat("carriers/strange/new-provider/beside", pinned(CHEAPEST), added);
/** Requests whose wording depends on what the row says, and rows that say it. */
const ASKED = {
	effort: { reasoning_effort: "none" },
	tools: {
		tools: [WEATHER],
		tool_choice: "required",
		parallel_tool_calls: false,
	},
	search: { tools: [{ type: "web_search", search_context_size: "low" }] },
	sampled: {
		temperature: 1.7,
		top_p: 0.4,
		stop: ["x"],
		seed: 5,
		max_tokens: 50,
	},
};
const SAYS = {
	native: { api_format: "provider-native" },
	little: {
		supported_parameters: JSON.stringify(["temperature", "tools"]),
		supported_tool_choices: JSON.stringify(["auto"]),
		max_temperature: 1,
	},
	searches: { web_search: true, web_search_format: "web_search_tool" },
	thinks: {
		reasoning: true,
		reasoning_efforts: JSON.stringify(["low", "high"]),
		supports_developer_role: false,
	},
};
for (const [row, columns] of Object.entries(SAYS)) {
	const given = withRows([
		[
			table,
			{
				...usual,
				id: "parity-listing-stranger",
				provider_id: stranger.providerId,
				api_format: "openai-chat-completions",
				...columns,
			},
		],
	]);
	for (const [name, request] of Object.entries(ASKED)) {
		chat(
			`carriers/said/${row}/${name}`,
			{ ...request, ...pinned(stranger.providerId) },
			given,
		);
	}
}
// Only the new provider is left: nobody may be told that there is none.
const alone = withRows([
	...FOUR_PROVIDERS.map((id) => four(id, { status: "inactive" })),
	[
		table,
		{
			...usual,
			id: "parity-listing-stranger",
			provider_id: stranger.providerId,
			api_format: "openai-chat-completions",
		},
	],
]);
chat("carriers/strange/only-new", {}, alone);

// Models only carriers have ----------------------------------------------------------------------

const NEW = "parity-carried-model";
const newModel = (columns = {}) => [
	"model",
	{
		id: NEW,
		name: "Carried",
		family: "carried",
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
const offered = (provider, columns = {}) => [
	table,
	{
		...usual,
		id: `parity-listing-${provider}-new`,
		model_id: NEW,
		provider_id: provider,
		external_id: "their-name",
		api_format: "openai-chat-completions",
		...columns,
	},
];
const CARRIED = {
	one: [newModel(), offered(CHEAPEST)],
	two: [newModel(), offered(CHEAPEST), offered(SECOND, HIGH)],
	free: [
		newModel({ free: true }),
		offered(CHEAPEST, { input_price: "0", output_price: "0" }),
	],
	unstable: [newModel({ stability: "unstable" }), offered(CHEAPEST)],
	thinks: [
		newModel(),
		offered(CHEAPEST, {
			reasoning: true,
			reasoning_efforts: JSON.stringify(["low", "high"]),
		}),
	],
	withdrawn: [newModel(), offered(CHEAPEST, { status: "inactive" })],
	expired: [
		newModel(),
		offered(CHEAPEST, { deactivated_at: "2026-01-05 00:00:00" }),
	],
};
for (const [name, rows] of Object.entries(CARRIED)) {
	const given = withRows(rows);
	both(`carriers/new/${name}`, { model: NEW }, given);
	chat(`carriers/new/${name}/pinned`, pinned(CHEAPEST, NEW), given);
	chat(`carriers/new/${name}/other`, pinned(THIRD, NEW), given);
	chat(
		`carriers/new/${name}/tools`,
		{
			model: NEW,
			...ASKED.tools,
			...ASKED.effort,
		},
		given,
	);
	chat(
		`carriers/new/${name}/region`,
		{ model: `${CHEAPEST}/${NEW}:nowhere` },
		given,
	);
}
chat(
	"carriers/new/fails",
	{ model: NEW },
	{
		...withRows(CARRIED.two),
		upstream: [fail(500), speak()],
	},
);

// Every API a listing can be asked over, by its provider's rules and by those of another ------------

/** Of a provider the first model with a deployment like that. */
const servedBy = (provider, fits = () => true) =>
	textModels.find(({ providers: list }) =>
		list.some((one) => one.providerId === provider && fits(one)),
	);
const answers = ({ supportsResponsesApi }) => supportsResponsesApi === true;
/** By name: the model, its provider, and the API the listing names, if not that of the catalogue's deployment. */
const OVER = {
	"responses/blind": [FOUR, stranger.providerId, "openai-responses"],
	"responses/openai": [servedBy("openai", answers), "openai"],
	"responses/azure": [servedBy("azure", answers), "azure"],
	"responses/named": [
		servedBy("openai", answers),
		"openai",
		"openai-responses",
	],
	"responses/mantle": [servedBy("aws-mantle", answers), "aws-mantle"],
	"responses/meta": [servedBy("meta", answers), "meta"],
	"responses/vertex": [servedBy("vertex-openai", answers), "vertex-openai"],
	"responses/split": [servedBy("sakana", answers), "sakana"],
	// Its thoughts go back as text, and the other one knows no system.
	"responses/deepseek": [
		textModels.find(({ id }) => id.startsWith("deepseek-v4")),
		stranger.providerId,
		"openai-responses",
	],
	"messages/blind": [FOUR, stranger.providerId, "anthropic-messages"],
	"messages/own": [servedBy("anthropic"), "anthropic"],
	"messages/vertex": [servedBy("vertex-anthropic"), "vertex-anthropic"],
	"messages/azure": [servedBy("azure-anthropic"), "azure-anthropic"],
	"messages/bedrock": [
		servedBy(
			"aws-bedrock",
			({ apiFormat }) => apiFormat === "anthropic-messages",
		),
		"aws-bedrock",
	],
	// Whose requests always have the same temperature and let it write a little at least.
	"messages/forced": [
		servedBy("openai", answers),
		stranger.providerId,
		"anthropic-messages",
	],
	"google/blind": [FOUR, stranger.providerId, "google-vertex"],
	"google/studio": [servedBy("google-ai-studio"), "google-ai-studio"],
	"google/vertex": [servedBy("google-vertex"), "google-vertex"],
	"google/named": [
		servedBy("google-ai-studio"),
		"google-ai-studio",
		"google-vertex",
	],
	"google/forced": [
		servedBy("openai", answers),
		stranger.providerId,
		"google-vertex",
	],
	"converse/claude": [
		textModels.find(
			({ family, providers: list }) =>
				family === "anthropic" &&
				list.some((one) => one.providerId === "aws-bedrock" && !one.apiFormat),
		),
		"aws-bedrock",
	],
	"converse/other": [
		textModels.find(
			({ family, providers: list }) =>
				family !== "anthropic" &&
				list.some((one) => one.providerId === "aws-bedrock" && !one.apiFormat),
		),
		"aws-bedrock",
	],
	"converse/new": [
		servedBy("openai", answers),
		"aws-bedrock",
		"provider-native",
	],
	"chat/bedrock": [
		servedBy("aws-bedrock", ({ crossRegionProfiles: some }) => some),
		"aws-bedrock",
	],
	"chat/bedrock-claude": [
		servedBy(
			"aws-bedrock",
			({ apiFormat }) => apiFormat === "anthropic-messages",
		),
		"aws-bedrock",
		"openai-chat-completions",
	],
	"responses/no-system": [
		models.find(({ supportsSystemRole }) => supportsSystemRole === false),
		stranger.providerId,
		"openai-responses",
	],
};
const OVER_SAYS = {
	same: {},
	little: SAYS.little,
	searches: SAYS.searches,
	thinks: SAYS.thinks,
	quiet: { reasoning: false, reasoning_efforts: null, web_search: true },
};
const OVER_ASKED = {
	...ASKED,
	thought: { reasoning_effort: "high", max_tokens: 9000 },
	replayed: {
		tools: [WEATHER],
		messages: [
			{ role: "system", content: "Be brief." },
			HELLO,
			{
				role: "assistant",
				content: null,
				reasoning: "They ask for the weather.",
				tool_calls: [
					{
						id: "call_1",
						type: "function",
						function: { name: WEATHER.function.name, arguments: "{}" },
					},
				],
			},
			{ role: "tool", tool_call_id: "call_1", content: "Rain." },
			{ role: "developer", content: "Answer in French." },
			HELLO,
		],
	},
};
for (const [kind, [one, provider, api]] of Object.entries(OVER)) {
	const has = one.providers.some(({ providerId }) => providerId === provider);
	const [, row] = imported(
		one,
		has ? provider : one.providers[0].providerId,
		LOW,
	);
	for (const [said, columns] of Object.entries(OVER_SAYS)) {
		const given = withRows([
			[
				table,
				{
					...row,
					id: "parity-listing-over",
					provider_id: provider,
					...(api && { api_format: api }),
					...columns,
				},
			],
		]);
		for (const [name, request] of Object.entries(OVER_ASKED)) {
			both(
				`carriers/over/${kind}/${said}/${name}`,
				{ ...request, ...pinned(provider, one.id) },
				given,
			);
		}
	}
}

// Azure's older deployments speak chat completions whatever the model could do, also for a listing.
const AZURE = servedBy("azure", answers);
const older = await managedKey("azure", {
	config: JSON.stringify({
		resource: "older-resource",
		deploymentType: "openai",
		apiVersion: "2025-01-01",
	}),
});
for (const [said, columns] of Object.entries(OVER_SAYS)) {
	for (const [name, request] of Object.entries(OVER_ASKED)) {
		both(
			`carriers/older/${said}/${name}`,
			{ ...request, ...pinned("azure", AZURE.id) },
			withRows([older, imported(AZURE, "azure", { ...LOW, ...columns })]),
		);
	}
}

// When it fails ----------------------------------------------------------------------------------

for (const status of [429, 500, 400]) {
	const upstream = [fail(status), speak()];
	both(`carriers/fails/${status}`, {}, { ...withRows(OFFERS.cheap), upstream });
	chat(`carriers/fails/${status}/pinned`, pinned(DEAREST), {
		...withRows(OFFERS.cheap),
		upstream,
	});
}
/** The catalogue's deployment fails, and the listing takes over. */
for (const status of [429, 500]) {
	const upstream = [fail(status), speak()];
	const given = {
		...withRows([four(SECOND, { ...LOW, stability: "unstable" })]),
		upstream,
	};
	both(`carriers/takes-over/${status}`, {}, given);
	chat(`carriers/takes-over/${status}/pinned`, pinned(CHEAPEST), given);
}
both(
	"carriers/session",
	{},
	{
		...withRows(OFFERS.cheap),
		headers: { "x-session-id": "carrier-1" },
	},
);

// Regions ----------------------------------------------------------------------------------------

const [{ provider, model: regional, regions }] = regionalRoutes;
const { id: model } = regional;
const [near, far] = regions.map(({ region }) => region);
const placed = [
	imported(regional, provider, LOW),
	imported(regional, provider, { ...HIGH, region: near }),
	imported(regional, provider, {
		...LOW,
		region: far,
		deactivated_at: "2026-01-05 00:00:00",
	}),
];
for (const [name, asked] of Object.entries({
	bare: model,
	pinned: `${provider}/${model}`,
	near: `${provider}/${model}:${near}`,
	expired: `${provider}/${model}:${far}`,
	unknown: `${provider}/${model}:nowhere`,
})) {
	both(`carriers/regions/${name}`, { model: asked }, withRows(placed));
	chat(
		`carriers/no-regions/${name}`,
		{ model: asked },
		withRows([imported(regional, provider, LOW)]),
	);
}

// The region is asked of a provider that lists nothing.
const shared = regionalRoutes.find(({ provider: id, model: { providers } }) =>
	providers.some(
		({ providerId, regions: some, deactivatedAt }) =>
			providerId !== id && !some && !deactivatedAt,
	),
);
if (shared) {
	const { providerId: other } = shared.model.providers.find(
		({ providerId, regions: some, deactivatedAt }) =>
			providerId !== shared.provider && !some && !deactivatedAt,
	);
	const [{ region }] = shared.regions;
	const offers = {
		listed: [imported(shared.model, other, LOW)],
		"taken-away": [
			imported(shared.model, shared.provider, { status: "inactive" }),
		],
		new: [
			imported(shared.model, other, LOW),
			imported(shared.model, other, { ...LOW, region: "nowhere" }),
		],
	};
	for (const [name, rows] of Object.entries(offers)) {
		for (const [asked, where] of [
			["theirs", `${other}/${shared.model.id}:${region}`],
			["nowhere", `${other}/${shared.model.id}:nowhere`],
			["regional", `${shared.provider}/${shared.model.id}:${region}`],
			["regional-nowhere", `${shared.provider}/${shared.model.id}:nowhere`],
		]) {
			chat(
				`carriers/region-beside/${name}/${asked}`,
				{ model: where },
				withRows(rows),
			);
		}
	}
}

// Plans ------------------------------------------------------------------------------------------

const premium = models.find(({ id }) => id === PREMIUM);
const theirs = premium.providers
	.filter(({ deactivatedAt }) => !deactivatedAt)
	.map(({ providerId }) => providerId);
const UNKEPT = { cached_input_price: null };
const KEPT = { cached_input_price: "0.000000001" };
for (const tenant of [
	"dev_fresh",
	"dev_hybrid",
	"dev_week",
	"dev_spent",
	"chat_starter",
	"chat_plus",
]) {
	for (const [name, rows] of Object.entries({
		kept: [four(DEAREST, { ...LOW, ...KEPT })],
		unkept: [four(CHEAPEST, { ...LOW, ...UNKEPT })],
		"never-kept": FOUR_PROVIDERS.map((id) => four(id, UNKEPT)),
		toolless: FOUR_PROVIDERS.map((id) => four(id, { ...KEPT, tools: false })),
		unstable: FOUR_PROVIDERS.map((id) =>
			four(id, { ...KEPT, stability: "unstable" }),
		),
	})) {
		chat(`carriers/plans/${tenant}/${name}`, {}, { tenant, ...withRows(rows) });
	}
	for (const [name, rows] of Object.entries({
		cheap: [imported(premium, theirs[0], LOW)],
		dear: [imported(premium, theirs.at(-1), HIGH)],
		withdrawn: [imported(premium, theirs[0], { status: "inactive" })],
	})) {
		chat(
			`carriers/plans/${tenant}/premium/${name}`,
			{ model: PREMIUM },
			{ tenant, ...withRows(rows) },
		);
	}
}

// A chain goes from a listed model to others -------------------------------------------------------

for (const [name, chain] of Object.entries({
	catalogue: [FOUR.id, PREMIUM],
	listed: [PREMIUM, FOUR.id],
	pinned: [`${DEAREST}/${FOUR.id}`, `${CHEAPEST}/${FOUR.id}`],
	auto: [FOUR.id, "auto"],
})) {
	both(
		`carriers/chain/${name}`,
		{ model: undefined, models: chain },
		{
			upstream: [...Array.from({ length: 4 }, () => fail(500)), speak()],
			poisons: true,
			...withRows([four(DEAREST, LOW)]),
		},
	);
}
both(
	"carriers/chain/own",
	{ model: undefined, models: [FOUR.id, `acme/${FOUR.id}`] },
	{
		tenant: "rival_dear",
		upstream: [...Array.from({ length: 4 }, () => fail(500)), speak()],
		poisons: true,
		...withRows([four(DEAREST, LOW)]),
	},
);

// Names ------------------------------------------------------------------------------------------

const renamed = aliases.find(({ model: id }) =>
	models
		.find((one) => one.id === id)
		.providers.some(
			({ regions: some, deactivatedAt }) => !some && !deactivatedAt,
		),
);
if (renamed) {
	const one = models.find(({ id }) => id === renamed.model);
	const { providerId } = one.providers.find(
		({ regions: some, deactivatedAt }) => !some && !deactivatedAt,
	);
	const given = withRows([imported(one, providerId, LOW)]);
	chat("carriers/alias", { model: renamed.alias }, given);
	chat(
		"carriers/alias/pinned",
		{ model: `${providerId}/${renamed.alias}` },
		given,
	);
}
// A model of a carrier's own that is called like another one. A rule against that one is against this one as well.
const [nickname] = NICKNAMED.names;
const namesake = withRows([
	newModel({ id: nickname }),
	offered(CHEAPEST, { model_id: nickname }),
]);
for (const rule of ["", "_model", "_name", "_other_name", "_stranger"]) {
	for (const [asked, model] of [
		["bare", nickname],
		["pinned", `${CHEAPEST}/${nickname}`],
	]) {
		chat(
			`carriers/namesake/${rule.slice(1) || "no-rule"}/${asked}`,
			{ model },
			{ ...namesake, tenant: rule ? `iam_namesake${rule}` : "t02" },
		);
	}
}
