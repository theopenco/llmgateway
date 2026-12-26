// policies/*: compliance policies: who may serve a request, what is kept of it, and what the organization is told.
import { casesWith, HELLO } from "../lib/cases.mjs";
import { fail, speak } from "../lib/formats.mjs";
import { POLICY_TENANTS, takeViolations } from "../lib/policies-seed.mjs";
import {
	aliases,
	FOUR,
	FOUR_PROVIDERS,
	textModels,
} from "../lib/providers.mjs";
import { orgId } from "../lib/seed.mjs";

const events = (tenant) => async (database) =>
	await takeViolations(database, orgId(tenant));
const { call } = casesWith({ env: "all", upstream: speak() });
const { chat: plainChat } = casesWith({
	env: "all",
	model: FOUR.id,
	upstream: speak(),
});
const chat = (name, body, options) =>
	plainChat(`policies/${name}`, body, {
		inspect: events(options.tenant),
		...options,
	});
const both = (name, body, options) => {
	chat(name, body, options);
	chat(`${name}-stream`, { ...body, stream: true }, options);
};

const [FIRST, SECOND, , FOURTH] = FOUR_PROVIDERS;
const serves = (wanted) =>
	textModels.find(({ id, providers }) => id !== FOUR.id && wanted(providers))
		?.id;
const KEEPING = textModels
	.flatMap(({ id, providers }) =>
		providers
			.filter(({ dataPolicy, regions }) => dataPolicy && !regions)
			.map(({ providerId }) => `${providerId}/${id}`),
	)
	.slice(0, 2);
const GOOGLE = serves((providers) =>
	providers.some(({ providerId }) => providerId === "google-ai-studio"),
);
const ALIAS = aliases.find(({ model }) => model !== FOUR.id);

for (const tenant of Object.keys(POLICY_TENANTS)) {
	both(`${tenant}/standard`, {}, { tenant });
	for (const provider of [FIRST, SECOND, FOURTH]) {
		chat(
			`${tenant}/named-${provider}`,
			{ model: `${provider}/${FOUR.id}` },
			{ tenant, coldOnly: true },
		);
	}
	for (const model of ["auto", "smart"]) {
		chat(`${tenant}/${model}`, { model }, { tenant, coldOnly: true });
	}
	chat(
		`${tenant}/another`,
		{ model: "gpt-4o-mini" },
		{ tenant, coldOnly: true },
	);
	chat(`${tenant}/alias`, { model: ALIAS.alias }, { tenant, coldOnly: true });
	chat(`${tenant}/custom`, { model: "acme/m" }, { tenant, coldOnly: true });
}

for (const tenant of [
	"policy_nothing_kept",
	"policy_logging",
	"policy_training",
]) {
	for (const model of KEEPING) {
		chat(`${tenant}/${model}`, { model }, { tenant, coldOnly: true });
	}
}

// Drawings: the provider may train on what customers send with keys of their own.
for (const tenant of ["policy_hybrid", "policy_own_keys", "policy_training"]) {
	chat(`${tenant}/drawing`, { model: "arrow-2" }, { tenant, coldOnly: true });
}

// Nothing is kept, not even what Google needs with the next turn.
const CALLED = {
	model: `google-ai-studio/${GOOGLE}`,
	messages: [
		HELLO,
		{
			role: "assistant",
			content: null,
			tool_calls: [
				{
					id: "call_1",
					type: "function",
					function: { name: "get_time", arguments: "{}" },
				},
			],
		},
		{ role: "tool", tool_call_id: "call_1", content: "noon" },
	],
};
for (const tenant of ["policy_key_nothing", "policy_open"]) {
	both(`${tenant}/tool-result`, CALLED, { tenant, coldOnly: true });
}

for (const tenant of [
	"policy_two_blocked",
	"policy_key_nothing",
	"policy_gdpr",
]) {
	for (const status of [400, 500]) {
		both(
			`${tenant}/fails-${status}`,
			{},
			{ tenant, upstream: [fail(status), speak()], poisons: true },
		);
	}
	chat(`${tenant}/bad-body`, { temperature: "hot" }, { tenant, expect: 400 });
	chat(
		`${tenant}/session`,
		{},
		{ tenant, headers: { "x-session-id": "policy-1" } },
	);
}

// Other endpoints ask this one.
call("policies/messages", {
	path: "/v1/messages",
	body: { model: FOUR.id, max_tokens: 100, messages: [HELLO] },
	tenant: "policy_nobody",
	inspect: events("policy_nobody"),
});

// What a provider states about itself -----------------------------------------------------------

const COMPANY = "parity-company";
const state = (columns) => async (_, database) => {
	await database.query(
		`insert into provider_company (id, name) values ($1, 'Parity')`,
		[COMPANY],
	);
	const names = Object.keys(columns);
	await database.query(
		`insert into provider_claim (id, provider_company_id, provider_id, matched_domain, status, ${names.join(", ")})
		values ('parity-claim', $1, $2, 'example.com', 'active', ${names.map((_name, index) => `$${index + 3}`).join(", ")})`,
		[COMPANY, SECOND, ...Object.values(columns)],
	);
};
const forget = async (_, database) => {
	await database.query("delete from provider_company where id = $1", [COMPANY]);
};
for (const [name, columns] of Object.entries({
	gdpr: { gdpr: true },
	"not-gdpr": { gdpr: false },
	everything: { gdpr: true, soc2: 2, iso27001: true, api_training: true },
})) {
	for (const tenant of ["policy_gdpr", "policy_iso", "policy_soc2_two"]) {
		chat(
			`${tenant}/stated-${name}`,
			{},
			{ tenant, coldOnly: true, before: state(columns), after: forget },
		);
	}
}
