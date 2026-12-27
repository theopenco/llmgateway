// canceled/*: clients that leave before the provider has counted their prompt, on every endpoint that asks for a chat. What
// they pay, what is kept of it, and what a turn before leaves in Redis for that.
import { silence } from "../lib/answers.mjs";
import {
	casesWith,
	HELLO,
	headersFor,
	nextTenant,
	SYSTEM,
	WEATHER,
} from "../lib/cases.mjs";
import { encodeRequest } from "../lib/client.mjs";
import { speak } from "../lib/formats.mjs";
import { textRoutes } from "../lib/providers.mjs";

const { add } = casesWith({ env: "all" });

export function routeOf(provider, matches = () => true) {
	const found = textRoutes.find(
		(route) => route.provider === provider && matches(route.mapping),
	);
	if (!found) {
		throw new Error(`no route of ${provider} fits`);
	}
	return `${provider}/${found.model.id}`;
}

const written = (mapping) => mapping.cacheWriteInputPrice !== undefined;
export const MODELS = {
	openai: "openai/gpt-4o-mini",
	responses: routeOf("openai", (mapping) => mapping.supportsResponsesApi),
	steps: routeOf(
		"openai",
		(mapping) => mapping.supportsResponsesApi && written(mapping),
	),
	claude: routeOf("anthropic", written),
	bedrock: routeOf(
		"aws-bedrock",
		(mapping) =>
			written(mapping) && mapping.externalId.startsWith("anthropic."),
	),
	google: routeOf("google-ai-studio"),
	alibaba: routeOf("alibaba"),
};
export const long = (n, word = "gateway") => `${word} `.repeat(n).trim();
export const user = (content) => ({ role: "user", content });
export const said = { role: "assistant", content: "A short answer." };
const MARK = { type: "ephemeral" };
const marked = (text, mark = MARK) => ({
	type: "text",
	text,
	cache_control: mark,
});

/** What is asked in `body.messages` as a request to another endpoint. */
const WORDED = {
	"/v1/chat/completions": (body) => body,
	"/v1/messages": ({ messages, ...body }) => ({
		max_tokens: 200,
		...body,
		system: "You are concise.",
		messages: messages.filter(({ role }) => role !== "system"),
	}),
	"/v1/responses": ({ messages, ...body }) => ({ ...body, input: messages }),
};

/** Asks everything in `turns` one after the other. The client of the last one leaves. */
export function leave(
	name,
	turns,
	{
		path = "/v1/chat/completions",
		after = { ms: 700 },
		headers,
		restMs = 0,
		...options
	} = {},
) {
	const tenant = options.tenant ?? nextTenant();
	const steps = turns.flatMap((turn, index) => {
		const body = JSON.stringify(WORDED[path](turn));
		return [
			{
				write: encodeRequest({
					method: "POST",
					path,
					headers: headersFor(tenant, body, headers),
					body,
				}),
			},
			...(index + 1 === turns.length
				? [{ hangUpAfter: after }]
				: [{ expect: index + 1 }, { sleep: restMs }]),
		];
	});
	add(`canceled/${name}`, {
		tenant,
		methods: turns.map(() => "POST"),
		steps,
		settleMs: 1500,
		...options,
	});
}

const FULL = { text: ["All ", "is ", "well."] };
/** Answers what says so, and keeps everybody else waiting. */
export const patient = (call) =>
	(JSON.stringify(call.json).includes("LAST") ? silence() : speak(FULL))(call);
export const slowly = speak(
	{ text: Array.from({ length: 40 }, (_, i) => ` word${i}`) },
	{ size: 150, gapMs: 60 },
);

for (const [kind, model] of Object.entries(MODELS)) {
	const first = { model, messages: [SYSTEM, user(long(1500))] };
	const last = {
		model,
		messages: [...first.messages, said, user(`LAST ${long(300)}`)],
	};
	leave(`${kind}/alone`, [last], { upstream: silence() });
	leave(`${kind}/alone-stream`, [{ ...last, stream: true }], {
		upstream: silence(),
	});
	leave(`${kind}/goes-on`, [first, last], { upstream: patient });
	leave(
		`${kind}/goes-on-stream`,
		[
			{ ...first, stream: true },
			{ ...last, stream: true },
		],
		{ upstream: patient },
	);
	leave(`${kind}/mid-stream`, [{ ...last, stream: true }], {
		upstream: slowly,
		after: { events: 6 },
	});
}

for (const kind of ["openai", "claude", "google"]) {
	const last = {
		model: MODELS[kind],
		messages: [SYSTEM, user(`LAST ${long(300)}`)],
	};
	const options = { env: "unpaid", upstream: silence() };
	leave(`unpaid/${kind}/alone`, [last], options);
	leave(`unpaid/${kind}/alone-stream`, [{ ...last, stream: true }], options);
	leave(`unpaid/${kind}/goes-on`, [{ ...last, messages: [HELLO] }, last], {
		...options,
		upstream: patient,
	});
	leave(`unpaid/${kind}/mid-stream`, [{ ...last, stream: true }], {
		...options,
		upstream: slowly,
		after: { events: 6 },
	});
}

const { claude, openai } = MODELS;
for (const [path, word] of [
	["/v1/messages", "messages"],
	["/v1/responses", "responses"],
]) {
	for (const [kind, model] of [
		["openai", openai],
		["claude", claude],
	]) {
		const first = { model, messages: [HELLO, said, user(long(1200))] };
		const last = {
			model,
			messages: [...first.messages, said, user(`LAST ${long(40)}`)],
		};
		const at = (name) => `${word}/${kind}/${name}`;
		leave(at("whole"), [last], { path, upstream: silence() });
		leave(at("stream"), [{ ...last, stream: true }], {
			path,
			upstream: silence(),
		});
		leave(at("goes-on"), [first, last], { path, upstream: patient });
		leave(at("mid-stream"), [{ ...last, stream: true }], {
			path,
			upstream: slowly,
			after: { events: 6 },
		});
	}
}

// What a provider is told to keep --------------------------------------------------------------

const marks = {
	"first-block": [
		[marked(long(3000)), { type: "text", text: `LAST ${long(500)}` }],
	],
	"last-block": [
		[{ type: "text", text: long(1500) }, marked(`LAST ${long(1500)}`)],
	],
	"an-hour": [
		[
			marked(long(4000), { ...MARK, ttl: "1h" }),
			{ type: "text", text: "LAST" },
		],
	],
	short: [[marked("LAST")]],
};
for (const [name, [content]] of Object.entries(marks)) {
	for (const kind of ["claude", "bedrock", "alibaba"]) {
		leave(
			`marks/${name}/${kind}`,
			[{ model: MODELS[kind], messages: [user(content)] }],
			{
				upstream: silence(),
			},
		);
	}
}
leave(
	"marks/moved",
	[
		{ model: claude, messages: [user([marked(long(3000))])] },
		{
			model: claude,
			messages: [
				user([{ type: "text", text: long(3000) }]),
				said,
				user([marked(`LAST ${long(2000)}`)]),
			],
		},
	],
	{ upstream: patient },
);

// Whose turn it was ----------------------------------------------------------------------------

const before = { model: openai, messages: [user(long(1500))] };
const next = {
	model: openai,
	messages: [...before.messages, said, user("LAST")],
};
leave("session", [before, next], {
	upstream: patient,
	headers: { "x-session-id": 'ses "é"' },
});
leave("other-tools", [before, { ...next, tools: [WEATHER] }], {
	upstream: patient,
});
leave(
	"tools",
	[
		{ ...before, tools: [WEATHER] },
		{ ...next, tools: [WEATHER] },
	],
	{ upstream: patient },
);
leave(
	"format",
	[
		{ ...before, response_format: { type: "json_object" } },
		{ ...next, response_format: { type: "json_object" } },
	],
	{ upstream: patient },
);
leave(
	"own-key",
	[before, next].map((turn) => ({ ...turn, model: routeOf("azure") })),
	{ upstream: patient, tenant: "byok_settings" },
);
leave("not-retained", [before, next], {
	upstream: patient,
	tenant: "noretention",
});
leave(
	"long",
	[
		{ model: openai, messages: [user(long(9000))] },
		{ model: openai, messages: [user(long(9000)), said, user("LAST")] },
	],
	{ upstream: patient, restMs: 400 },
);
leave("same-again", [before, before], {
	upstream: (() => {
		const seen = new WeakSet();
		return (call) => {
			// Both requests are the same, but come on connections that wait or do not.
			if (seen.has(call.req.socket)) {
				return silence()(call);
			}
			seen.add(call.req.socket);
			return speak(FULL)(call);
		};
	})(),
});
leave(
	"search",
	[
		{
			...next,
			model: MODELS.responses,
			tools: [{ type: "web_search", max_uses: 2 }],
		},
	],
	{ upstream: silence() },
);
leave("flex", [{ ...next, model: MODELS.responses, service_tier: "flex" }], {
	upstream: silence(),
});
leave(
	"picture",
	[
		{
			model: openai,
			messages: [
				user([
					{ type: "text", text: "LAST" },
					{
						type: "image_url",
						image_url: {
							url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
						},
					},
				]),
			],
		},
	],
	{ upstream: silence() },
);
