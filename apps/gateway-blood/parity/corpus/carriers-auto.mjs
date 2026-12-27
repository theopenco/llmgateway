// carriers-auto/*: listings of carriers when `auto`, `smart` or a dynamic route chooses the model.
import { casesWith, say, WEATHER } from "../lib/cases.mjs";
import { fail, speak } from "../lib/formats.mjs";
import { carrier, imported, managed, withRows } from "../lib/listings.mjs";
import { models } from "../lib/providers.mjs";
import { GIVEN_UP } from "../lib/rivals-seed.mjs";
import { judged, rated } from "./smart.mjs";

const PREFIX = "rival_auto_";
const { both, chat } = casesWith({
	env: "licensed",
	model: "auto",
	tenant: `${PREFIX}listed`,
	upstream: judged(rated(1)),
});
const WAYS = { auto: "auto", smart: "smart", route: "dynamic/plain" };
const TENANTS = ["listed", "listed_credits", "listed_own", "listed_keyed"];

const named = (name) => models.find(({ id }) => id === name);
const HAIKU = named("claude-haiku-4-5");
const SONNET = named("claude-sonnet-4-6");
const THINKER = named("gpt-5-mini");
const LOW = { input_price: "0.00000001", output_price: "0.00000002" };
const HIGH = { input_price: "0.001", output_price: "0.002" };
const [FIRST, CLOUD, THIRD] = HAIKU.providers.map(
	({ providerId }) => providerId,
);
const hers = (provider, columns) => imported(HAIKU, provider, columns);
const EVERYBODY = [FIRST, CLOUD, THIRD];
const PAST = "2026-01-05 00:00:00";

// Who is chosen ----------------------------------------------------------------------------------

const OFFERS = {
	same: [hers(FIRST)],
	cheap: [hers(FIRST, LOW)],
	dear: [hers(FIRST, HIGH)],
	renamed: [hers(FIRST, { ...LOW, external_id: "their-name" })],
	free: [hers(FIRST, { input_price: "0", output_price: "0" })],
	unpriced: [hers(FIRST, { input_price: null, output_price: null })],
	unstable: [hers(FIRST, { ...LOW, stability: "unstable" })],
	small: [hers(FIRST, { ...LOW, context_size: 3000 })],
	third: [hers(THIRD, LOW)],
	cloud: [hers(CLOUD, LOW)],
	regions: [
		hers(CLOUD, LOW),
		hers(CLOUD, { ...LOW, region: "us", input_price: "0.000000005" }),
		hers(CLOUD, { ...HIGH, region: "eu" }),
	],
	withdrawn: [hers(FIRST, { status: "inactive" })],
	"one-left": [CLOUD, THIRD].map((id) => hers(id, { status: "inactive" })),
	"none-left": EVERYBODY.map((id) => hers(id, { status: "inactive" })),
	expired: [hers(FIRST, { ...LOW, deactivated_at: PAST })],
	"all-expired": EVERYBODY.map((id) => hers(id, { deactivated_at: PAST })),
	two: [hers(FIRST, LOW), hers(THIRD, HIGH)],
	"other-model": [imported(SONNET, FIRST, LOW)],
	"dear-others": [
		...EVERYBODY.map((id) => hers(id, HIGH)),
		imported(SONNET, FIRST, LOW),
	],
	thinker: THINKER.providers.map(({ providerId }) =>
		imported(THINKER, providerId, LOW),
	),
};
for (const [name, rows] of Object.entries(OFFERS)) {
	for (const [way, model] of Object.entries(WAYS)) {
		for (const tenant of name === "same" || name === "cheap" || name === "dear"
			? TENANTS
			: ["listed", "listed_own"]) {
			chat(
				`carriers-auto/who/${name}/${way}/${tenant}`,
				{ model },
				{ tenant: PREFIX + tenant, ...withRows(rows) },
			);
		}
	}
}
both("carriers-auto/streamed", {}, withRows(OFFERS.cheap));
for (const route of ["others", "cloud", "thinker", "sonnet"]) {
	chat(
		`carriers-auto/route/${route}`,
		{ model: `dynamic/${route}` },
		withRows([...OFFERS.regions, ...OFFERS["other-model"]]),
	);
}

// A model the catalogue has given up ---------------------------------------------------------------

const [{ providerId: LAST }] = GIVEN_UP.providers;
const AFTER = {
	nobody: [],
	revived: [imported(GIVEN_UP, LAST, LOW)],
	expired: [imported(GIVEN_UP, LAST, { deactivated_at: PAST })],
	withdrawn: GIVEN_UP.providers.map(({ providerId }) =>
		imported(GIVEN_UP, providerId, { status: "inactive" }),
	),
};
for (const [name, rows] of Object.entries(AFTER)) {
	chat(
		`carriers-auto/given-up/${name}/route`,
		{ model: "dynamic/retired" },
		withRows(rows),
	);
	chat(
		`carriers-auto/given-up/${name}/smart`,
		{ model: "smart" },
		{ tenant: `${PREFIX}listed_retired`, ...withRows(rows) },
	);
}

// What the request asks for ------------------------------------------------------------------------

const ASKS = {
	tools: { tools: [WEATHER] },
	json: { response_format: { type: "json_object" } },
	effort: { reasoning_effort: "high" },
	"no-reasoning": { no_reasoning: true },
	"free-only": { free_models_only: true },
	"max-price": { max_price: { prompt: 0.05, completion: 0.1 } },
	"small-price": { max_price: { prompt: 0.00000002, completion: 0.00000004 } },
	"many-tokens": { max_tokens: 60_000 },
	"long-prompt": say("Tell me about ".repeat(3000)),
	cheapest: { routing: "price" },
	flex: { service_tier: "flex" },
};
for (const [what, body] of Object.entries(ASKS)) {
	for (const [way, model] of Object.entries(WAYS)) {
		chat(
			`carriers-auto/ask/${what}/${way}`,
			{ ...body, model },
			withRows([...OFFERS.cheap, ...OFFERS["other-model"]]),
		);
	}
	chat(
		`carriers-auto/ask/${what}/less`,
		body,
		withRows([
			hers(FIRST, {
				...LOW,
				tools: false,
				json_output: false,
				json_output_schema: false,
				vision: false,
				max_output: 1000,
			}),
		]),
	);
}
for (const [way, model] of Object.entries(WAYS)) {
	for (const tenant of ["listed", "listed_own"]) {
		both(
			`carriers-auto/session/${way}/${tenant}`,
			{ model },
			{
				tenant: PREFIX + tenant,
				headers: { "x-session-id": "a-listed-session" },
				...withRows(OFFERS.two),
			},
		);
	}
}

// None of the models has room for this, so all of them end at the model for that.
for (const [name, rows] of Object.entries({
	cheap: OFFERS.renamed,
	dear: OFFERS.dear,
	two: OFFERS.two,
	regions: OFFERS.regions,
	withdrawn: OFFERS["none-left"],
	expired: OFFERS["all-expired"],
	efforts: [
		hers(FIRST, { ...LOW, reasoning_efforts: JSON.stringify(["high"]) }),
		hers(THIRD, { ...LOW, reasoning_efforts: JSON.stringify(["medium"]) }),
	],
	thoughtless: [hers(FIRST, { ...LOW, reasoning: false })],
})) {
	for (const tenant of TENANTS) {
		both(
			`carriers-auto/nobody/${name}/${tenant}`,
			{ max_tokens: 9_000_000 },
			{ tenant: PREFIX + tenant, ...withRows(rows) },
		);
	}
	chat(
		`carriers-auto/nobody/${name}/fails`,
		{ max_tokens: 9_000_000 },
		{
			upstream: [fail(500), fail(500), speak()],
			poisons: true,
			...withRows(rows),
		},
	);
}

// Failures -----------------------------------------------------------------------------------------

for (const [way, model] of Object.entries(WAYS)) {
	for (const offer of ["cheap", "two", "regions", "dear-others"]) {
		both(
			`carriers-auto/fails/${way}/${offer}`,
			{ model },
			{
				upstream: [fail(500), speak()],
				poisons: true,
				...withRows(OFFERS[offer]),
			},
		);
	}
	chat(
		`carriers-auto/fails/everyone/${way}`,
		{ model },
		{ upstream: fail(500), poisons: true, ...withRows(OFFERS.two) },
	);
	chat(
		`carriers-auto/no-fallback/${way}`,
		{ model },
		{
			upstream: fail(500),
			poisons: true,
			headers: { "x-no-fallback": "true" },
			...withRows(OFFERS.cheap),
		},
	);
}

// Carriers the catalogue does not know, and what they say of thinking --------------------------------

const SKY = "parity-cloud-sky";
const HILL = "parity-cloud-hill";
const [table, usual] = hers(FIRST, {
	...LOW,
	external_id: "flown",
	api_format: "openai-chat-completions",
});
const flown = (provider, columns = {}) => [
	table,
	{
		...usual,
		id: `parity-listing-${provider}-${HAIKU.id}-${columns.region ?? ""}`,
		provider_id: provider,
		...columns,
	},
];
const sky = [...carrier("sky"), await managed(SKY)];
const hill = [...carrier("hill"), await managed(HILL)];
const efforts = (...list) => ({
	reasoning: true,
	reasoning_efforts: JSON.stringify(list),
});
const OUTSIDE = {
	cheap: [...sky, flown(SKY)],
	dear: [...sky, flown(SKY, HIGH)],
	keyless: [...carrier("sky"), flown(SKY)],
	revoked: [...carrier("sky", { status: "revoked" }), flown(SKY)],
	"no-streams": [...sky, flown(SKY, { streaming: false })],
	two: [
		...sky,
		...hill,
		flown(SKY, efforts("high")),
		flown(HILL, { ...efforts("low", "medium", "high"), ...HIGH }),
	],
	nobody: [],
	"nobody-else": [
		...sky,
		...hill,
		...EVERYBODY.map((id) => hers(id, { status: "inactive" })),
		flown(SKY, efforts("high")),
		flown(HILL, { ...efforts("low", "medium", "high"), ...HIGH }),
	],
};
for (const [name, rows] of Object.entries(OUTSIDE)) {
	for (const [way, model] of Object.entries(WAYS)) {
		both(`carriers-auto/outside/${name}/${way}`, { model }, withRows(rows));
		chat(
			`carriers-auto/outside/${name}/${way}/fails`,
			{ model },
			{ upstream: [fail(500), speak()], poisons: true, ...withRows(rows) },
		);
		// `auto` without thinking leaves one model alone, whose terms TypeScript reads once more than this gateway.
		for (const reasoning_effort of [
			...(way === "auto" ? [] : ["none"]),
			...["low", "high", "max"],
		]) {
			chat(
				`carriers-auto/outside/${name}/${way}/${reasoning_effort}`,
				{ model, reasoning_effort },
				withRows(rows),
			);
		}
	}
	chat(
		`carriers-auto/outside/${name}/nobody`,
		{ max_tokens: 9_000_000 },
		withRows(rows),
	);
}

// Beside models of the organization's own ----------------------------------------------------------

for (const tenant of ["cheap", "dear", "every_model", "dear_keyed"]) {
	for (const [way, model] of Object.entries(WAYS)) {
		for (const offer of ["cheap", "dear"]) {
			chat(
				`carriers-auto/rivals/${way}/${tenant}/${offer}`,
				{ model },
				{ tenant: PREFIX + tenant, ...withRows(OFFERS[offer]) },
			);
		}
	}
}
