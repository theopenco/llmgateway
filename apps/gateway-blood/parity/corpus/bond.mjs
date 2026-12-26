// bond/*: conversations that send back encrypted reasoning, which only the key it came from can read. Redis knows which.
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";

import { casesWith, fill, HELLO, nextTenant, WEATHER } from "../lib/cases.mjs";
import { fail, speak } from "../lib/formats.mjs";
import { textModels } from "../lib/providers.mjs";
import { orgId } from "../lib/seed.mjs";
import { WORKTREE } from "../lib/stack.mjs";
import { keyId, managed } from "./managed.mjs";

/** The first model that reasons with each of these providers. */
const modelOf = (...ids) =>
	textModels.find(
		({ providers, stability }) =>
			!stability &&
			ids.every((id) =>
				providers.some(
					({ providerId, reasoning, stability: own }) =>
						providerId === id && reasoning && !own,
				),
			),
	).id;
const MODEL = modelOf("openai", "azure");
const SIGNED = modelOf("google-ai-studio", "google-vertex");
const { both, chat } = casesWith({
	env: "keys",
	model: MODEL,
	upstream: speak(),
});

const DATA = "gAAAAABparity-encrypted-reasoning==";
const QUESTION = { role: "user", content: "And tomorrow?" };
const SEALED = [
	HELLO,
	{
		role: "assistant",
		content: "Hello.",
		reasoning_details: [
			{
				type: "reasoning.encrypted",
				data: DATA,
				id: "rs_0a1b",
				format: "openai-responses-v1",
				index: 0,
			},
		],
	},
	QUESTION,
];
/** A call whose signature only the gateway may still have. */
const CALLED = [
	HELLO,
	{
		role: "assistant",
		content: null,
		tool_calls: [
			{
				id: "call_bond1",
				type: "function",
				function: { name: "get_weather", arguments: '{"city":"Paris"}' },
			},
		],
	},
	{ role: "tool", tool_call_id: "call_bond1", content: "Sunny." },
];

const pinKey = (tenant, id) =>
	`reasoning_credential:${orgId(tenant)}:${createHash("sha256").update(id).digest("hex").slice(0, 32)}`;

/** The pin of a key in the environment, the `nth` of the variable. */
const inEnvironment =
	(provider, envVarName, nth = 1, token) =>
	async () => {
		const { getApiKeyFingerprint } = await import(
			pathToFileURL(`${WORKTREE}/packages/shared/dist/api-key-hash.js`).href
		);
		return {
			provider,
			apiKeyHash: getApiKeyFingerprint(
				token ?? `sk-parity-${provider}${nth > 1 ? `-${nth}` : ""}`,
			),
			source: "env",
			envVarName,
		};
	};
const stored = (provider, source, providerKeyId) => () => ({
	provider,
	apiKeyHash: "0".repeat(64),
	source,
	providerKeyId,
});
const OPENAI = inEnvironment("openai", "LLM_OPENAI_API_KEY", 2);
const AZURE = inEnvironment("azure", "LLM_AZURE_API_KEY", 2);

const pinned =
	(tenant, pin, id = `data:${DATA}`, more) =>
	async (redis, database) => {
		const value = typeof pin === "function" ? await pin() : pin;
		await redis.set(
			pinKey(tenant, id),
			typeof value === "string" ? value : JSON.stringify(value),
		);
		await more?.(redis, database);
	};

function bound(name, pin, body = {}, options = {}) {
	const { tenant = nextTenant(), more, id, add = chat, ...rest } = options;
	add(
		`bond/${name}`,
		{ messages: SEALED, ...body },
		{ tenant, before: pinned(tenant, pin, id, more), ...rest },
	);
}

bound("second-key", OPENAI, {}, { add: both });
bound("dearer-provider", AZURE, {}, { add: both });
bound("in-session", AZURE, {}, { headers: { "x-session-id": "bond-1" } });
bound(
	"long",
	AZURE,
	{ messages: [{ role: "system", content: "word ".repeat(9000) }, ...SEALED] },
	{},
);
bound("named", OPENAI, { model: `openai/${MODEL}` });
bound("named-other", OPENAI, { model: `azure/${MODEL}` });
bound("effort", AZURE, { reasoning_effort: "high" });
bound("auto", OPENAI, { model: "auto" });
bound("no-such-key", inEnvironment("azure", "LLM_AZURE_API_KEY", 7));
bound("no-such-variable", inEnvironment("azure", "LLM_GONE_API_KEY"));
bound("no-such-provider", inEnvironment("gone", "LLM_GONE_API_KEY"));
bound("refused-before", { rejected: true });
bound("unreadable", "{");
bound(
	"key-fails",
	AZURE,
	{},
	{ add: both, upstream: [fail(500), speak()], poisons: true },
);
bound(
	"key-refused",
	AZURE,
	{},
	{ upstream: [fail(401), speak()], poisons: true },
);
bound(
	"signed-call",
	inEnvironment("google-ai-studio", "LLM_GOOGLE_AI_STUDIO_API_KEY", 2),
	{ model: SIGNED, messages: CALLED, tools: [WEATHER] },
	{ id: "call:call_bond1", add: both },
);

// Keys of the organization's own -----------------------------------------------------------------

const ownKey = (tenant) => `parity-provider-key-${tenant}`;
const setStatus = (tenant, status) => async (_redis, database) =>
	await database.query("update provider_key set status = $1 where id = $2", [
		status,
		ownKey(tenant),
	]);

for (const tenant of ["byok", "hybridbyok"]) {
	const own = stored("openai", "byok", ownKey(tenant));
	bound(`own/${tenant}`, own, {}, { tenant });
	bound(
		`own/${tenant}/going`,
		own,
		{},
		{
			tenant,
			more: setStatus(tenant, "pending_deletion"),
			after: setStatus(tenant, "active"),
		},
	);
	bound(
		`own/${tenant}/deleted`,
		own,
		{},
		{
			tenant,
			more: setStatus(tenant, "deleted"),
			after: setStatus(tenant, "active"),
		},
	);
	bound(
		`own/${tenant}/of-others`,
		stored("openai", "byok", ownKey("byok_several")),
		{},
		{ tenant },
	);
	bound(`own/${tenant}/of-platform`, OPENAI, {}, { tenant });
}
bound("own/not-with-credits", stored("openai", "byok", ownKey("byok")));

// The platform's stored keys -----------------------------------------------------------------------

function boundTo(name, keys, options = {}) {
	const tenant = options.tenant ?? nextTenant();
	managed(
		`bond/${name}`,
		keys,
		{ model: MODEL, messages: SEALED },
		{
			env: "keys",
			tenant,
			before: async (redis) => {
				await pinned(tenant, stored("azure", "managed", keyId(1)))(redis);
				await options.more?.(redis);
			},
		},
	);
}

const AZURE_KEYS = [{ provider: "azure" }, { provider: "azure" }];
const config = { resource: "parity-resource" };
const pair = (more) => [
	{ provider: "azure", config },
	{ provider: "azure", config, ...more },
];
boundTo("second", pair());
boundTo("without-settings", AZURE_KEYS);
boundTo("at-its-cap", pair({ max_rpm: 1 }), {
	more: fill(`rate_limit:provider_key:rpm:${keyId(1)}`, 1, 5000),
});
boundTo("for-calls-of-its-own", pair({ traffic_scope: "internal" }));
boundTo("for-another-kind", pair({ audience: "{enterprise}" }));
boundTo("kept-for-others", pair({ dedicated_organization_ids: "{somebody}" }));
boundTo("other-models", pair({ allowed_models: "{gpt-4o-mini}" }));
boundTo(
	"one-is-ours",
	pair({}).concat([
		{
			provider: "azure",
			config,
			dedicated_organization_ids: `{${orgId("t05")}}`,
		},
	]),
	{ tenant: "t05" },
);
managed(
	"bond/variable-replaced",
	[{ provider: "azure", config }],
	{ model: MODEL, messages: SEALED },
	{
		env: "keys",
		tenant: "t06",
		before: pinned("t06", AZURE),
	},
);
