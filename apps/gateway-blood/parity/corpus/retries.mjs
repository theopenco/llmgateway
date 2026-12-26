// retry/*: a provider fails, and the next provider, the next key or nobody answers instead.
import { dropBeforeHeaders, reply, silence } from "../lib/answers.mjs";
import { casesWith } from "../lib/cases.mjs";
import {
	byHost,
	fail,
	failInside,
	sayNothing,
	speak,
} from "../lib/formats.mjs";
import { measured } from "../lib/metrics.mjs";
import { FOUR, FOUR_PROVIDERS, textModels } from "../lib/providers.mjs";

const { chat, both } = casesWith({ env: "all", model: FOUR.id });
const [FIRST] = FOUR_PROVIDERS;
const PINNED = `${FIRST}/${FOUR.id}`;

/** Ways to fail. A process never trusts a key again after 401 and 403, so those restart it. */
const FAILURES = {
	...Object.fromEntries(
		[
			400, 401, 402, 403, 404, 408, 409, 413, 422, 429, 500, 502, 503, 504, 529,
		].map((status) => [
			status,
			{ answer: fail(status), poisons: status === 401 || status === 403 },
		]),
	),
	reset: { answer: dropBeforeHeaders() },
	timeout: { answer: silence() },
	"empty-answer": { answer: sayNothing() },
	"empty-body": { answer: reply("") },
	"no-content": { answer: reply("", { status: 204 }) },
	"reset-content": { answer: reply("", { status: 205 }) },
	"proxy-authentication": { answer: fail(407) },
	"not-json": { answer: reply("<html>gateway</html>", { status: 502 }) },
	"error-in-200": { answer: failInside(500, "Internal error") },
	"rate-limit-in-200": { answer: failInside(429, "Too many requests") },
	"bad-key-as-400": {
		answer: fail(400, "API key not valid. Please pass a valid API key.", {
			code: "invalid_api_key",
		}),
		poisons: true,
	},
	"no-credit-as-400": {
		answer: fail(400, "Your credit balance is too low to access the API."),
	},
	"no-quota-as-429": {
		answer: fail(429, "You exceeded your current quota.", {
			code: "insufficient_quota",
		}),
	},
	"context-length": {
		answer: fail(400, "This model's maximum context length is 1000 tokens.", {
			code: "context_length_exceeded",
		}),
	},
	"content-filter": {
		answer: fail(400, "The request was blocked by our content policy.", {
			code: "content_filter",
		}),
	},
	"retry-after": {
		answer: fail(429, "Slow down", { headers: { "retry-after": "12" } }),
	},
};
const only = (...names) =>
	Object.entries(FAILURES).filter(([name]) => names.includes(name));

for (const [name, { answer, poisons }] of Object.entries(FAILURES)) {
	both(
		`retry/next-provider/${name}`,
		{},
		{
			upstream: [answer, speak()],
			poisons,
		},
	);
}
both(
	"retry/third-provider/500-429",
	{},
	{
		upstream: [fail(500), fail(429), speak()],
	},
);
for (const [name, { answer, poisons }] of only(
	"400",
	"401",
	"429",
	"500",
	"529",
	"reset",
	"error-in-200",
)) {
	both(`retry/all-fail/${name}`, {}, { upstream: answer, poisons });
}
chat(
	"retry/all-fail/timeout",
	{},
	{
		upstream: silence(),
		timeoutMs: 30_000,
	},
);
both(
	"retry/all-fail/each-differently",
	{},
	{
		upstream: [fail(503), fail(429), dropBeforeHeaders(), fail(400)],
	},
);
both("retry/all-fail/refused-connection", {}, { refuseUpstream: true });

// A named provider is asked again after 1 and 2 seconds, and nobody else is --------------------

for (const [name, { answer, poisons }] of only(
	"400",
	"401",
	"404",
	"429",
	"500",
	"503",
	"reset",
	"timeout",
	"empty-answer",
	"error-in-200",
)) {
	both(
		`retry/pinned/${name}`,
		{ model: PINNED },
		{ upstream: [answer, speak()], poisons },
	);
}
for (const [name, { answer }] of only("429", "500", "reset")) {
	chat(
		`retry/pinned-all-fail/${name}`,
		{ model: PINNED },
		{ upstream: answer },
	);
}
chat(
	"retry/pinned/refused-connection",
	{ model: PINNED },
	{ refuseUpstream: { forMs: 500 }, upstream: speak() },
);

const noFallback = { headers: { "x-no-fallback": "true" } };
for (const [name, { answer }] of only("400", "429", "500", "reset")) {
	for (const [kind, model] of [
		["bare", FOUR.id],
		["pinned", PINNED],
	]) {
		chat(
			`retry/no-fallback/${kind}-${name}`,
			{ model },
			{ upstream: [answer, speak()], ...noFallback },
		);
	}
}
chat(
	"retry/no-fallback/header-false",
	{},
	{
		upstream: [fail(500), speak()],
		headers: { "x-no-fallback": "false" },
	},
);

// A named provider that has been failing is replaced before it is even asked --------------------

const poor = (others = 100) =>
	measured(
		FOUR.id,
		FOUR.providers.map(({ providerId }) => ({
			uptime: providerId === FIRST ? 20 : others,
			latencyMs: 400,
			tokensPerSecond: 80,
		})),
	);
both(
	"retry/poor-uptime/pinned",
	{ model: PINNED },
	{ upstream: speak(), ...poor() },
);
chat(
	"retry/poor-uptime/pinned-and-fails",
	{ model: PINNED },
	{ upstream: [fail(500), speak()], ...poor() },
);
chat(
	"retry/poor-uptime/pinned-no-fallback",
	{ model: PINNED },
	{ upstream: speak(), ...poor(), ...noFallback },
);
chat(
	"retry/poor-uptime/everyone",
	{ model: PINNED },
	{ upstream: speak(), ...poor(25) },
);

// From one API to another ----------------------------------------------------------------------

const servedBy = (...wanted) =>
	textModels.find(({ providers }) =>
		wanted.every((id) => providers.some(({ providerId }) => providerId === id)),
	).id;
for (const [name, model] of Object.entries({
	claude: servedBy("anthropic", "azure-anthropic", "aws-bedrock"),
	gemini: servedBy("google-ai-studio", "google-vertex"),
	gpt: servedBy("openai", "azure", "aws-mantle"),
})) {
	for (const status of [429, 500, 529]) {
		both(
			`retry/${name}/${status}`,
			{ model },
			{ upstream: [fail(status), speak()] },
		);
	}
	chat(
		`retry/${name}/error-first-in-stream`,
		{ model, stream: true },
		{ upstream: [failInside(529, "Overloaded"), speak()] },
	);
}
for (const status of [429, 500]) {
	chat(
		`retry/auto/${status}`,
		{ model: "auto" },
		{ upstream: [fail(status), speak()] },
	);
}

// The exchange of a service account for an access token ----------------------------------------

const VERTEX = `vertex-anthropic/${
	textModels.find(({ providers }) =>
		providers.some(({ providerId }) => providerId === "vertex-anthropic"),
	).id
}`;
for (const [name, token] of Object.entries({
	granted: undefined,
	rejected: reply({ error: "invalid_grant" }, { status: 400 }),
	broken: reply("oops", { status: 503 }),
	silent: dropBeforeHeaders(),
	"cut-off": reply('{"access_token":"ya29', { cutAt: 9 }),
})) {
	// Each runs in processes that never had a token, and leaves none behind.
	chat(
		`retry/access-token/${name}`,
		{ model: VERTEX },
		{ upstream: speak(), token, fresh: true, poisons: true },
	);
}

// Two keys per provider ------------------------------------------------------------------------

const keys = casesWith({ env: "keys", model: FOUR.id, poisons: true });
for (const [name, { answer }] of only(
	"400",
	"401",
	"403",
	"429",
	"500",
	"reset",
)) {
	keys.both(
		`retry/next-key/${name}`,
		{ model: PINNED },
		{ upstream: [answer, speak()] },
	);
	keys.chat(`retry/next-key-bare/${name}`, {}, { upstream: [answer, speak()] });
	keys.chat(
		`retry/both-keys/${name}`,
		{},
		{
			upstream: [answer, answer, speak()],
		},
	);
}
keys.chat(
	"retry/no-key-left/pinned",
	{ model: PINNED },
	{ upstream: fail(500) },
);
keys.chat("retry/no-key-left/bare", {}, { upstream: fail(500) });
keys.chat("retry/first-key/no-failure", {}, { upstream: speak() });
keys.chat(
	"retry/one-host-down/bare",
	{},
	{
		upstream: byHost({ [FIRST.split("-")[0]]: fail(500) }, speak()),
	},
);
