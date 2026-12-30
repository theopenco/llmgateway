// carriers-wording/*: listings that are asked in a way few are: another API for searches, regions nobody knows, deployments that
// draw, and models that are for other endpoints or work on a picture.
import { casesWith, HELLO, say, WEATHER } from "../lib/cases.mjs";
import { speak } from "../lib/formats.mjs";
import { imported, withRows } from "../lib/listings.mjs";
import { models, textModels } from "../lib/providers.mjs";
import { ANSWERS, good, serving } from "./drawings.mjs";

const { both, chat } = casesWith({
	env: "all",
	tenant: "t02",
	upstream: speak(),
});
const LOW = { input_price: "0.00000001", output_price: "0.00000002" };
/** What a row can say, the last one a word nobody knows. */
const APIS = [
	...["provider-native", "openai-chat-completions", "openai-responses"],
	...["google-vertex", "anthropic-messages", "odd-format"],
];
const listed = (model, provider, columns) =>
	imported(model, provider, { ...LOW, ...columns });
const isActive = ({ deactivatedAt }) =>
	!deactivatedAt || new Date(deactivatedAt) > new Date();
/** The first model the provider has a deployment like that of. */
const having = (provider, fits = () => true, list = models) =>
	list.find(({ providers }) =>
		providers.some((one) => one.providerId === provider && fits(one)),
	);
/** Whether the provider knows the model by another name, and lets it think. */
const isRenamed = ({ id, providers }, provider) =>
	providers.some(
		(one) =>
			one.providerId === provider && one.reasoning && one.externalId !== id,
	);
/** The row of a deployment the catalogue has of another provider. */
const strange = (model, provider, columns) => {
	const [table, row] = listed(model, model.providers[0].providerId, columns);
	return [
		table,
		{ ...row, id: `parity-listing-${provider}-strange`, provider_id: provider },
	];
};

const SEARCH = { type: "web_search", search_context_size: "low" };
const ASKED = {
	plain: {},
	effort: { reasoning_effort: "high", max_tokens: 9000 },
	quiet: { reasoning_effort: "none" },
	tools: { tools: [WEATHER], tool_choice: "required" },
	sampled: {
		temperature: 1.7,
		top_p: 0.4,
		stop: ["x"],
		seed: 5,
		max_tokens: 50,
	},
	schema: {
		response_format: {
			type: "json_schema",
			json_schema: {
				name: "s",
				strict: true,
				description: "d",
				schema: { type: "object", properties: {} },
			},
		},
	},
	replayed: {
		messages: [
			{ role: "system", content: "Be brief." },
			HELLO,
			{ role: "assistant", content: "Hello.", reasoning: "They greet me." },
			{ role: "developer", content: "Answer in French." },
			HELLO,
		],
	},
};
const SEARCHED = {
	search: { tools: [SEARCH] },
	"search-and-tools": { tools: [SEARCH, WEATHER], reasoning_effort: "high" },
	"search-replayed": { tools: [SEARCH], ...ASKED.replayed },
	"search-forced": { tools: [SEARCH], tool_choice: { type: "web_search" } },
	"search-stored": { tools: [{ ...SEARCH, external_web_access: false }] },
};
const SAYS = {
	same: {},
	little: {
		supported_parameters: JSON.stringify(["temperature", "tools"]),
		supported_tool_choices: JSON.stringify(["auto"]),
		max_temperature: 1,
	},
	quiet: { reasoning: false, reasoning_efforts: null },
	thinks: {
		reasoning: true,
		reasoning_efforts: JSON.stringify(["low", "high"]),
		supports_developer_role: false,
	},
	"no-search": { web_search: false },
};

// Searches over another API than the rest ----------------------------------------------------------

const searching = textModels.find(({ providers }) =>
	providers.some(({ webSearchApiFormat }) => webSearchApiFormat),
);
const { providerId: searcher } = searching.providers.find(
	({ webSearchApiFormat }) => webSearchApiFormat,
);
for (const api_format of APIS) {
	for (const [said, columns] of Object.entries(SAYS)) {
		const given = withRows([
			listed(searching, searcher, { api_format, ...columns }),
		]);
		for (const [name, request] of Object.entries({ ...ASKED, ...SEARCHED })) {
			(said === "same" ? both : chat)(
				`carriers-wording/searching/${api_format}/${said}/${name}`,
				{ model: `${searcher}/${searching.id}`, ...request },
				given,
			);
		}
	}
}

// Providers whose own API nobody else has ----------------------------------------------------------

const agent = having(
	"perplexity",
	({ usesPerplexityAgentApi: uses }) => uses,
	textModels,
);
const older = having(
	"perplexity",
	({ usesPerplexityAgentApi: uses, reasoning }) => !uses && !reasoning,
	models.filter(({ output }) => (output ?? ["text"]).join() === "text"),
);
const NAMES = {
	agent: [listed(agent, "perplexity"), `perplexity/${agent.id}`],
	"agent-renamed": [
		listed(agent, "perplexity", {
			external_id: "their-name",
			web_search: false,
		}),
		`perplexity/${agent.id}`,
	],
	"agent-elsewhere": [
		listed(agent, "perplexity", { api_format: "openai-chat-completions" }),
		`perplexity/${agent.id}`,
	],
	older: [listed(older, "perplexity"), `perplexity/${older.id}`],
	unlisted: [strange(searching, "perplexity"), `perplexity/${searching.id}`],
	fal: [strange(searching, "fal-ai"), `fal-ai/${searching.id}`],
	"fal-elsewhere": [
		strange(searching, "fal-ai", { api_format: "anthropic-messages" }),
		`fal-ai/${searching.id}`,
	],
};
for (const [name, [row, model]] of Object.entries(NAMES)) {
	for (const [asked, request] of Object.entries({ ...ASKED, ...SEARCHED })) {
		both(
			`carriers-wording/own-api/${name}/${asked}`,
			{ model, ...request },
			withRows([row]),
		);
	}
}

// Regions nobody knows ----------------------------------------------------------------------------

for (const provider of [
	...["alibaba", "google-vertex", "vertex-anthropic", "vertex-openai"],
	...["aws-bedrock", "aws-mantle"],
]) {
	// One the gateway has another name for, if there is one.
	const named = textModels.toSorted(
		(a, b) => isRenamed(b, provider) - isRenamed(a, provider),
	);
	const model = having(provider, undefined, named);
	for (const [kind, region] of Object.entries({
		label: "mars-north1",
		odd: "mars_north1",
	})) {
		for (const api_format of [undefined, "openai-chat-completions"]) {
			const own = api_format ? { api_format } : {};
			const given = withRows([
				listed(model, provider, own),
				listed(model, provider, {
					...own,
					region,
					output_price: "0.000000005",
				}),
			]);
			for (const [asked, name] of Object.entries({
				bare: model.id,
				pinned: `${provider}/${model.id}`,
				placed: `${provider}/${model.id}:${region}`,
			})) {
				both(
					`carriers-wording/region/${provider}/${kind}/${api_format ?? "own"}/${asked}`,
					{ model: name, reasoning_effort: "high" },
					given,
				);
			}
		}
	}
}

// Deployments that draw -----------------------------------------------------------------------------

const picture = (name) => ({
	type: "image_url",
	image_url: {
		url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	},
	...(name && { name }),
});
const DRAWN = {
	plain: { messages: [{ role: "user", content: "Draw a circle." }] },
	edit: say([{ type: "text", text: "Make it red." }, picture()]),
	large: {
		...say([{ type: "text", text: "Make it red." }, picture()]),
		image_config: { image_size: "3840x2160" },
	},
	two: {
		messages: [{ role: "user", content: "Draw a circle." }],
		image_config: { n: 2, image_size: "1024x1024" },
	},
};
for (const provider of Object.keys(ANSWERS)) {
	const one = having(
		provider,
		(mapping) =>
			mapping.imageGenerations &&
			isActive(mapping) &&
			!mapping.supportsResponsesApi,
	);
	for (const [said, columns] of Object.entries({
		renamed: { external_id: "their/name", cache_read_input_price: "0.0000001" },
		large: { external_id: "wan2.7-image-theirs" },
		placed: { region: "mars-north1" },
	})) {
		const row = listed(one, provider, columns);
		const rows = columns.region ? [listed(one, provider), row] : [row];
		for (const [name, request] of Object.entries(DRAWN)) {
			both(
				`carriers-wording/drawing/${provider}/${said}/${name}`,
				{
					model: `${provider}/${one.id}${columns.region ? `:${columns.region}` : ""}`,
					...request,
				},
				{
					coldOnly: true,
					tenant: "pinnedtier",
					upstream: serving(good(provider)),
					...withRows(rows),
				},
			);
		}
	}
	for (const api_format of APIS.slice(1)) {
		for (const name of ["plain", "edit"]) {
			const request = DRAWN[name];
			for (const [answered, upstream] of Object.entries({
				drawn: serving(good(provider)),
				said: speak(),
			})) {
				both(
					`carriers-wording/drawing/${provider}/${api_format}/${name}/${answered}`,
					{ model: `${provider}/${one.id}`, ...request },
					{
						coldOnly: true,
						tenant: "pinnedtier",
						upstream,
						...withRows([listed(one, provider, { api_format })]),
					},
				);
			}
		}
	}
}

// Models that are no chats, or need a picture -------------------------------------------------------

const [CARRIER] = searching.providers.map(({ providerId }) => providerId);
const NEW = "parity-carried-kind";
const carried = (columns, row) => [
	[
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
	],
	listed(searching, CARRIER, {
		id: "parity-listing-kind",
		model_id: NEW,
		api_format: "openai-chat-completions",
		...row,
	}),
];
for (const output of [
	...[["embedding"], ["audio", "video"], ["image"], ["text", "image"]],
	...[[], ["text", "audio"], ["decision"], ["search"]],
]) {
	const given = withRows(carried({ output: JSON.stringify(output) }));
	for (const [asked, model] of [
		["bare", NEW],
		["pinned", `${CARRIER}/${NEW}`],
	]) {
		both(
			`carriers-wording/kind/${output.join("-") || "none"}/${asked}`,
			{ model },
			given,
		);
	}
}
for (const [name, request] of Object.entries(DRAWN)) {
	both(
		`carriers-wording/kind/needs-a-picture/${name}`,
		{ model: NEW, ...request },
		withRows(carried({ image_input_required: true })),
	);
}
/** Of the catalogue, by what they are for. */
const KINDS = {
	embeds: ({ embeddings }) => embeddings,
	speaks: ({ speechGenerations }) => speechGenerations,
	films: ({ videoGenerations }) => videoGenerations,
	hears: ({ transcriptions }) => transcriptions,
	live: ({ realtime }) => realtime,
	transcribes: ({ realtimeTranscription }) => realtimeTranscription,
	reranks: ({ rerank }) => rerank,
	decides: ({ decisions }) => decisions,
	reads: ({ ocr }) => ocr,
};
for (const [kind, is] of Object.entries(KINDS)) {
	const model = models.find(({ providers }) =>
		providers.some((one) => is(one) && isActive(one)),
	);
	const { providerId } = model.providers.find(
		(one) => is(one) && isActive(one),
	);
	for (const [name, rows] of Object.entries({
		listed: [listed(model, providerId)],
		stranger: [
			[
				listed(model, providerId)[0],
				{
					...listed(model, providerId)[1],
					id: "parity-listing-kind",
					provider_id: CARRIER,
					api_format: "openai-chat-completions",
				},
			],
		],
	})) {
		chat(
			`carriers-wording/kind/${kind}/${name}`,
			{ model: model.id },
			withRows(rows),
		);
		chat(
			`carriers-wording/kind/${kind}/${name}/pinned`,
			{ model: `${rows[0][1].provider_id}/${model.id}` },
			withRows(rows),
		);
	}
}
const needy = models.filter(({ imageInputRequired }) => imageInputRequired);
for (const model of needy.slice(0, 2)) {
	const [{ providerId }] = model.providers;
	for (const [name, request] of Object.entries(DRAWN)) {
		chat(
			`carriers-wording/kind/needs-a-picture/${model.id}/${name}`,
			{ model: model.id, ...request },
			{
				tenant: "pinnedtier",
				upstream: serving(good(providerId)),
				...withRows([listed(model, providerId)]),
			},
		);
	}
}
