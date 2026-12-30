// rival-auto/*: models of an organization's own providers when `auto`, `smart` or a dynamic route chooses.
import { dropBeforeHeaders } from "../lib/answers.mjs";
import {
	casesWith,
	CHAT,
	headersFor,
	HELLO,
	say,
	SYSTEM,
	WEATHER,
} from "../lib/cases.mjs";
import { encodeRequest } from "../lib/client.mjs";
import { fail, speak } from "../lib/formats.mjs";
import { RIVAL_TENANTS } from "../lib/rivals-seed.mjs";
import { judged, rated } from "./smart.mjs";

const PREFIX = "rival_auto_";
const { add, both, chat } = casesWith({
	env: "licensed",
	model: "auto",
	tenant: `${PREFIX}cheap`,
	upstream: judged(rated(1)),
});
const WAYS = { auto: "auto", smart: "smart", route: "dynamic/plain" };

for (const tenant of Object.keys(RIVAL_TENANTS)) {
	if (!tenant.startsWith(PREFIX) || tenant.endsWith("_failing")) {
		continue;
	}
	const short = tenant.slice(PREFIX.length);
	both(`rival-auto/who/auto/${short}`, {}, { tenant });
	chat(`rival-auto/who/smart/${short}`, { model: "smart" }, { tenant });
	chat(`rival-auto/who/route/${short}`, { model: "dynamic/plain" }, { tenant });
}

// `auto` and `smart` keep their meaning behind the name of an own provider.
for (const model of ["acme/auto", "acme/smart"]) {
	for (const tenant of ["cheap", "cheap_own", "other_model", "policed"]) {
		both(
			`rival-auto/named/${model}/${tenant}`,
			{ model },
			{ tenant: PREFIX + tenant },
		);
	}
}

// None of the models has room for this, so all of them end at the model for that.
for (const model of ["auto", "acme/auto"]) {
	for (const tenant of ["cheap", "restricted"]) {
		both(
			`rival-auto/nobody/${model}/${tenant}`,
			{ model, max_tokens: 9_000_000 },
			{ tenant: PREFIX + tenant },
		);
	}
}

// Nobody knows where an own provider runs, so the gateway of the EU has none.
for (const tenant of ["cheap", "cheap_own", "other_model", "keyed"]) {
	for (const model of ["auto", "acme/auto", "acme/smart", "acme/custom"]) {
		chat(
			`rival-auto/europe/${model}/${tenant}`,
			{ model },
			{ tenant: PREFIX + tenant, env: "europe" },
		);
	}
}

// Which of its own providers a route names ---------------------------------------------------------

for (const route of [
	"named",
	"by-name",
	"any-own",
	"other-own",
	"others",
	"thinker",
	"sonnet",
]) {
	for (const tenant of ["cheap", "dear", "two", "every_model"]) {
		chat(
			`rival-auto/route/${route}/${tenant}`,
			{ model: `dynamic/${route}` },
			{ tenant: PREFIX + tenant },
		);
	}
}

// What the request asks for ------------------------------------------------------------------------

const ASKS = {
	tools: { tools: [WEATHER] },
	"forced-tools": { tools: [WEATHER], tool_choice: "required" },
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
	for (const tenant of ["cheap", "unsure", "zero", "every_model"]) {
		chat(`rival-auto/ask/${what}/${tenant}`, body, { tenant: PREFIX + tenant });
	}
	for (const way of ["smart", "route"]) {
		chat(
			`rival-auto/ask/${what}/${way}`,
			{ ...body, model: WAYS[way] },
			{ tenant: `${PREFIX}every_model` },
		);
	}
}
for (const [way, model] of Object.entries(WAYS)) {
	for (const tenant of ["cheap", "dear", "keyed", "thinker", "cache_priced"]) {
		both(
			`rival-auto/session/${way}/${tenant}`,
			{ model },
			{
				tenant: PREFIX + tenant,
				headers: { "x-session-id": "an-own-session" },
			},
		);
	}
	chat(
		`rival-auto/no-fallback/${way}`,
		{ model },
		{ tenant: `${PREFIX}keyed`, headers: { "x-no-fallback": "true" } },
	);
}

// Failures -----------------------------------------------------------------------------------------

for (const [way, model] of Object.entries(WAYS)) {
	for (const tenant of [
		"cheap_own",
		"keyed",
		"keyed_own",
		"dear_keyed",
		"two",
	]) {
		both(
			`rival-auto/fails/${way}/${tenant}`,
			{ model },
			{
				tenant: PREFIX + tenant,
				upstream: [fail(500), speak()],
				poisons: true,
			},
		);
	}
	chat(
		`rival-auto/fails/everyone/${way}`,
		{ model },
		{ tenant: `${PREFIX}keyed`, upstream: fail(500), poisons: true },
	);
}
for (const status of [400, 401, 429]) {
	chat(
		`rival-auto/fails/status/${status}`,
		{},
		{
			tenant: `${PREFIX}keyed_own`,
			upstream: [fail(status), speak()],
			poisons: status === 401,
		},
	);
}
chat(
	"rival-auto/fails/drops",
	{},
	{ tenant: `${PREFIX}keyed`, upstream: [dropBeforeHeaders, speak()] },
);

/** Six requests that fail at the organization's own provider, then two that see how it has been doing. */
function outage(name, model, headers = {}) {
	const tenant = `${PREFIX}failing`;
	const body = JSON.stringify({ model, messages: [SYSTEM, HELLO] });
	const write = encodeRequest({
		method: "POST",
		path: CHAT,
		headers: headersFor(tenant, body, headers),
		body,
	});
	add(`rival-auto/outage/${name}`, {
		tenant,
		fresh: true,
		poisons: true,
		methods: Array.from({ length: 14 }, () => "POST"),
		upstream: [
			...Array.from({ length: 6 }, () => [fail(500), speak()]).flat(),
			speak(),
		],
		steps: Array.from({ length: 14 }, (_, index) => [
			{ write },
			{ expect: index + 1 },
		]).flat(),
	});
}
for (const [way, model] of Object.entries(WAYS)) {
	outage(way, model);
}
outage("in-session", "auto", { "x-session-id": "an-own-outage" });
