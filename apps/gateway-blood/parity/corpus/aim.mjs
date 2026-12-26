// aim/*: where a key leads. Keys without a setting they need, with one no provider would take, with a base URL or a
// secret nobody can call with, and API keys of Google's that do not say to which project they belong.
import { events, reply, stream } from "../lib/answers.mjs";
import { WEATHER } from "../lib/cases.mjs";
import { fail, speak, TOOL_CALLS } from "../lib/formats.mjs";
import { textRoutes } from "../lib/providers.mjs";
import { orgId } from "../lib/seed.mjs";
import { managed } from "./managed.mjs";

const OWN = "apikeysmode";
const modelOf = (provider, fits = () => true) => {
	const { model } = textRoutes.find(
		(route) => route.provider === provider && fits(route.mapping ?? {}),
	);
	return `${provider}/${model.id}`;
};
/** The same key as one of the platform's and as one of an organization's, plain and streamed. */
function aimed(name, provider, { config, options, ...key }, more = {}) {
	const { model = modelOf(provider), body, ...rest } = more;
	for (const stream of [undefined, true]) {
		const end = stream ? "-stream" : "";
		managed(
			`aim/${name}/platform${end}`,
			[{ provider, config, ...key }],
			{ model, stream, ...body },
			{ isFresh: true, ...rest },
		);
		managed(
			`aim/${name}/own${end}`,
			[
				{
					provider,
					options,
					managed: false,
					organization_id: orgId(OWN),
					...key,
				},
			],
			{ model, stream, ...body },
			{ isFresh: true, tenant: OWN, ...rest },
		);
	}
}
/** A setting by the name it has among those of the platform's keys and of an organization's. */
const setting = (platform, own, value) => ({
	config: { [platform]: value },
	options: { [own]: value },
});

// Settings -------------------------------------------------------------------------------------

aimed("azure/none", "azure", {});
aimed(
	"azure/misshapen",
	"azure",
	setting("resource", "azure_resource", "bad.resource/x"),
);
aimed("azure-anthropic/none", "azure-anthropic", {});
aimed(
	"azure-anthropic/misshapen",
	"azure-anthropic",
	setting("resource", "azure_anthropic_resource", "bad_resource"),
);
aimed("cloudflare/none", "cloudflare", {});
aimed(
	"cloudflare/misshapen",
	"cloudflare",
	setting("accountId", "cloudflare_account_id", "NOT-AN-ACCOUNT"),
);
aimed(
	"google-vertex/no-such-place",
	"google-vertex",
	setting("region", "google_vertex_region", "nowhere.example"),
);
aimed("google-vertex/oauth-without-project", "google-vertex", {
	...setting("tokenType", "google_vertex_token_type", "oauth"),
});
aimed(
	"alibaba/misshapen",
	"alibaba",
	setting("workspaceId", "alibaba_workspace_id", "bad.workspace"),
	{ model: `${modelOf("alibaba")}:cn-hongkong` },
);

// Azure's older deployments speak chat completions, whatever the model could do -----------------

const RESPONDS = modelOf(
	"azure",
	({ supportsResponsesApi }) => supportsResponsesApi,
);
const older = {
	config: {
		resource: "older-resource",
		deploymentType: "openai",
		apiVersion: "2025-01-01",
	},
	options: {
		azure_resource: "older-resource",
		azure_deployment_type: "openai",
		azure_api_version: "2025-01-01",
	},
};
aimed("azure/older", "azure", older, { model: RESPONDS });
aimed("azure/older/tools", "azure", older, {
	model: RESPONDS,
	body: { tools: [WEATHER], max_tokens: 500, reasoning_effort: "low" },
	upstream: speak({ tools: TOOL_CALLS }),
});
aimed("azure/older/fails", "azure", older, {
	model: RESPONDS,
	upstream: fail(500),
});
managed(
	"aim/azure/chat-api",
	[
		{
			provider: "azure",
			config: { resource: "some-resource", useResponsesApi: "false" },
		},
	],
	{ model: RESPONDS },
);
for (const [name, keys] of [
	["older-then-newer", [older.config, { resource: "newer-resource" }]],
	["newer-then-older", [{ resource: "newer-resource" }, older.config]],
	["astray-then-newer", [{}, { resource: "newer-resource" }]],
	["newer-then-astray", [{ resource: "newer-resource" }, {}]],
]) {
	for (const stream of [undefined, true]) {
		managed(
			`aim/azure/${name}${stream ? "-stream" : ""}`,
			keys.map((config) => ({ provider: "azure", config })),
			{ model: RESPONDS, stream },
			{ upstream: [fail(500), speak()], isFresh: true },
		);
	}
}

// Keys of Vertex AI without a project ------------------------------------------------------------

const GEMINI = modelOf("google-vertex");
const named = (message) => reply({ error: { message } }, { status: 404 });
/** Answers whoever asks for the project, and everybody else. */
const probed = (answer, other) => (call) =>
	call.req.url.includes("llmgateway-project-probe")
		? answer(call)
		: other(call);
const PROJECT = named(
	"Publisher Model `projects/4711/locations/global/publishers/google/models/llmgateway-project-probe` was not found.",
);
const projects = {
	found: PROJECT,
	unnamed: named("Not found"),
	served: reply({ candidates: [] }),
	refused: fail(403),
	garbled: reply("<html>", { status: 404 }),
};
for (const [name, answer] of Object.entries(projects)) {
	aimed(
		`project/${name}`,
		"google-vertex",
		{ token: `AIza-${name}` },
		{ model: GEMINI, upstream: probed(answer, speak()) },
	);
}
managed(
	"aim/project/at-second",
	[
		{ provider: "google-vertex", config: { project: "first-project" } },
		{ provider: "google-vertex", token: "AIza-second" },
	],
	{ model: GEMINI },
	{
		upstream: ((calls) => (call) => {
			calls = call.record.nth === 0 ? 0 : calls;
			return probed(PROJECT, calls++ === 0 ? fail(500) : speak())(call);
		})(0),
		isFresh: true,
	},
);

// Base URLs and secrets nobody can call with ------------------------------------------------------

const HOST = "http://localhost:{port}";
const BASES = {
	credentials: "https://user:secret@api.example.com/v1",
	nonsense: "api.example.com",
	scheme: "ftp://api.example.com",
	port: "https://api.example.com:25",
	"no-such-port": "https://api.example.com:99999",
	"no-such-host": "https://no-such-host.invalid/a b/?x=ü",
	dots: `${HOST}/a/../b c/ü`,
	query: `${HOST}/v1?key=1&other=' x`,
	fragment: `${HOST}/v1#part`,
	ipv6: "http://[::1]:28999/v1",
};
const SECRETS = {
	masked: "sk-abc…wxyz",
	accents: "schlüssel-ÿ",
	spaces: " sk 1 \n",
	lines: "sk\n1",
	// `fetch` lets this pass and undici throws over it. When that is the first request to an address, undici 8.12 waits for
	// ever for the connection it was about to open (`kProtocolProbe` of its pool), and so does every later request over TLS to
	// that address: TypeScript answers all of them with a timeout until it is started again.
	control: "sk\u00011",
};
for (const provider of ["openai", "anthropic", "google-ai-studio"]) {
	const model = modelOf(provider);
	const own = { managed: false, organization_id: orgId(OWN), provider };
	const options = { tenant: OWN, isFresh: true };
	for (const stream of [undefined, true]) {
		const end = stream ? "-stream" : "";
		for (const [name, base_url] of Object.entries(BASES)) {
			managed(
				`aim/base/${name}/${provider}${end}`,
				[{ ...own, base_url }],
				{ model, stream },
				options,
			);
		}
		for (const [name, token] of Object.entries(SECRETS)) {
			managed(
				`aim/secret/${name}/${provider}${end}`,
				[{ ...own, token }],
				{ model, stream },
				name === "control"
					? { ...options, coldOnly: true, poisons: true }
					: options,
			);
		}
	}
}

// A key for `llmgateway/custom`, which is whatever its base URL says ------------------------------

const ANYTHING = {
	provider: "llmgateway",
	managed: false,
	organization_id: orgId(OWN),
	base_url: HOST,
};
const failedLate = stream(
	events([
		{
			id: "chatcmpl-1",
			object: "chat.completion.chunk",
			choices: [{ index: 0, delta: {}, finish_reason: "error" }],
		},
	]),
);
/** The Responses API's events, although chat completions were asked for. */
const otherEvents = (...more) =>
	stream(
		events([
			{
				type: "response.created",
				response: { id: "resp_1", status: "in_progress" },
				sequence_number: 0,
			},
			...more,
			{
				type: "error",
				error: {
					type: "too_many_requests",
					code: "rate_limit_exceeded",
					message: "Token rate limit exceeded",
				},
				sequence_number: 1,
			},
		]),
	);
for (const [name, upstream] of [
	["other-events", otherEvents()],
	[
		"other-events-late",
		otherEvents({
			type: "response.output_text.delta",
			delta: "Partial answer",
			output_index: 0,
			content_index: 0,
		}),
	],
	["served", speak()],
	["limited", fail(429)],
	["down", fail(500)],
	["failed-late", failedLate],
]) {
	for (const streamed of [undefined, true]) {
		managed(
			`aim/anything/${name}${streamed ? "-stream" : ""}`,
			[ANYTHING],
			{ model: "llmgateway/custom", stream: streamed },
			{ tenant: OWN, upstream, isFresh: true },
		);
	}
}

// Secrets that cannot be read --------------------------------------------------------------------

const SEALED = { token_ciphertext: "v2:broken" };
aimed("sealed", "openai", SEALED);
for (const [name, keys] of [
	["sealed-then-good", [SEALED, {}]],
	["good-then-sealed", [{}, SEALED]],
]) {
	managed(
		`aim/${name}`,
		keys.map((key) => ({ provider: "openai", ...key })),
		{ model: modelOf("openai") },
		{ upstream: [fail(500), speak()], isFresh: true },
	);
}

// Service accounts ---------------------------------------------------------------------------------

for (const provider of ["vertex-openai", "vertex-anthropic"]) {
	const model = modelOf(provider);
	aimed(`account/nonsense/${provider}`, provider, { token: "{}" }, { model });
	aimed(
		`account/no-text/${provider}`,
		provider,
		{ token: "sk-no-json" },
		{ model },
	);
	aimed(
		`account/cannot-sign/${provider}`,
		provider,
		{
			token: JSON.stringify({
				client_email: "a@b.example",
				private_key: "no key",
				project_id: "p",
			}),
		},
		{ model },
	);
}
