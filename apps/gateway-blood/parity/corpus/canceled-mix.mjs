// canceled/*, what comes together with a client that leaves: answers that stop in their first events or half way, other
// attempts and models before, wallets, tools, several choices, tiers, searches.
import { silence } from "../lib/answers.mjs";
import { casesWith, HELLO, SYSTEM, WEATHER } from "../lib/cases.mjs";
import { searching } from "../lib/engines.mjs";
import { fail, halt, REASONING, speak, TOOL_CALLS } from "../lib/formats.mjs";
import { FOUR, textRoutes } from "../lib/providers.mjs";
import {
	leave,
	long,
	MODELS,
	patient,
	routeOf,
	said,
	slowly,
	user,
} from "./canceled.mjs";

const ASK = { messages: [SYSTEM, user(`LAST ${long(1500)}`)] };
const STREAM = { ...ASK, stream: true };
const cold = { coldOnly: true };
const KINDS = ["openai", "responses", "claude", "bedrock", "google"];

// How far the answer had come -------------------------------------------------------------------
for (const kind of KINDS) {
	const model = MODELS[kind];
	leave(`halted/${kind}/half-of-it`, [{ ...ASK, model }], {
		...cold,
		upstream: halt({}, 0),
	});
	for (const events of [1, 2, 3, 5]) {
		leave(`halted/${kind}/${events}`, [{ ...STREAM, model }], {
			...cold,
			upstream: halt({}, events),
		});
	}
	// The answer is complete, but its counts are missing.
	leave(`halted/${kind}/uncounted`, [{ ...STREAM, model }], {
		...cold,
		upstream: halt({ usage: null }, -1),
	});
	leave(`halted/${kind}/thinks`, [{ ...STREAM, model }], {
		...cold,
		upstream: halt({ reasoning: REASONING }, 4),
	});
	leave(`halted/${kind}/calls`, [{ ...STREAM, model, tools: [WEATHER] }], {
		...cold,
		upstream: halt({ text: [], tools: TOOL_CALLS.slice(0, 1) }, 5),
	});
	for (const path of ["/v1/messages", "/v1/responses"]) {
		leave(`halted/${kind}/3${path}`, [{ ...STREAM, model }], {
			...cold,
			path,
			upstream: halt({}, 3),
		});
	}
}

// Pictures of a megabyte, which take their time on every line.
const LARGE = {
	data: Buffer.alloc(1_000_000).toString("base64"),
	type: "image/png",
};
for (const [name, options, events] of [
	["one", { images: [LARGE] }, 2],
	["two", { images: [LARGE, LARGE] }, 3],
	["uncounted", { images: [LARGE], usage: null }, 2],
]) {
	leave(
		`pictures/${name}`,
		[{ ...STREAM, model: "google-ai-studio/gemini-3-pro-image" }],
		{
			...cold,
			upstream: halt(options, events),
		},
	);
}

// What came before ------------------------------------------------------------------------------
const PAIR = { models: [MODELS.openai, MODELS.claude], model: undefined };
const waits = { ...cold, after: { ms: 1500 }, poisons: true };
for (const [name, asked] of [
	["whole", ASK],
	["stream", STREAM],
]) {
	leave(`after/failure/${name}`, [{ ...asked, model: FOUR.id }], {
		...waits,
		upstream: [fail(503), silence()],
	});
	leave(`after/slow-failure/${name}`, [{ ...asked, model: FOUR.id }], {
		...waits,
		upstream: [fail(503, undefined, { delayMs: 2500 }), silence()],
		settleMs: 3000,
	});
	leave(`after/other-model/${name}`, [{ ...asked, ...PAIR }], {
		...waits,
		upstream: [fail(503), silence()],
	});
	leave(`after/other-model-halted/${name}`, [{ ...asked, ...PAIR }], {
		...waits,
		upstream: [fail(503), halt({}, 3)],
	});
}

// Who pays --------------------------------------------------------------------------------------
for (const tenant of ["guest_paying", "guest_hybrid", "guest_poor"]) {
	const options = { ...cold, tenant, leavesHeld: true };
	for (const path of [
		"/v1/chat/completions",
		"/v1/messages",
		"/v1/responses",
	]) {
		leave(
			`guest/${tenant}${path}`,
			[{ ...ASK, model: MODELS.openai, max_tokens: 100 }],
			{
				...options,
				path,
				upstream: silence(),
			},
		);
	}
	leave(
		`guest/${tenant}/mid-stream`,
		[{ ...STREAM, model: MODELS.openai, max_tokens: 100 }],
		{
			...options,
			upstream: slowly,
			after: { events: 6 },
		},
	);
}

// What was asked for ----------------------------------------------------------------------------
const midway = { ...cold, upstream: slowly, after: { events: 6 } };
for (const kind of KINDS) {
	const model = MODELS[kind];
	leave(
		`shape/${kind}/few-tokens`,
		[{ ...STREAM, model, max_tokens: 17 }],
		midway,
	);
}
leave(
	"shape/choices",
	[{ ...STREAM, model: MODELS.openai, n: 2, max_tokens: 20 }],
	midway,
);
leave("shape/choices-whole", [{ ...ASK, model: MODELS.openai, n: 3 }], {
	...cold,
	upstream: silence(),
});
leave(
	"shape/priority",
	[{ ...ASK, model: MODELS.responses, service_tier: "priority" }],
	{
		...cold,
		upstream: silence(),
	},
);
leave(
	"shape/priority-stream",
	[{ ...STREAM, model: MODELS.responses, service_tier: "priority" }],
	midway,
);
leave(
	"shape/flex-stream",
	[{ ...STREAM, model: MODELS.responses, service_tier: "flex" }],
	midway,
);
leave("shape/auto", [{ ...ASK, model: "auto" }], {
	...cold,
	upstream: silence(),
});

// Turns with a search ---------------------------------------------------------------------------
const SEARCH = { type: "web_search" };
const PAGES = [{ url: "https://example.com/a", title: "A" }];
const FOUND = {
	text: ["All ", "is ", "well."],
	searches: [{ query: "gateway", pages: PAGES }],
};
const talk = (model, more = {}) => {
	const first = { model, messages: [SYSTEM, user(long(1500))], ...more };
	return [
		first,
		{ ...first, messages: [...first.messages, said, user("LAST")] },
	];
};
const native = (provider) =>
	routeOf(
		provider,
		(mapping) => mapping.webSearch === true && !mapping.regions,
	);
for (const provider of ["openai", "anthropic", "google-ai-studio"]) {
	const turns = talk(native(provider), { tools: [SEARCH] });
	const searched = (call) =>
		(JSON.stringify(call.json).includes("LAST") ? silence() : speak(FOUND))(
			call,
		);
	leave(`searched/${provider}/whole`, turns, { ...cold, upstream: searched });
	leave(
		`searched/${provider}/stream`,
		turns.map((turn) => ({ ...turn, stream: true })),
		{
			...cold,
			upstream: searched,
		},
	);
	leave(
		`searched/${provider}/not-again`,
		[turns[0], { ...turns[1], tools: undefined }],
		{ ...cold, upstream: searched },
	);
}
// The gateway searches itself, before the only call or between two.
const plain = ({ model, mapping }) =>
	mapping.webSearch !== true &&
	!mapping.regions &&
	!model.stability &&
	!model.free;
const groq = (has) => {
	const { provider, model } =
		textRoutes.find(
			(route) =>
				route.provider === "groq" &&
				plain(route) &&
				Boolean(route.mapping.tools) === has,
		) ??
		textRoutes.find(
			(route) => plain(route) && Boolean(route.mapping.tools) === has,
		);
	return `${provider}/${model.id}`;
};
const LOOK = speak({
	text: ["Let me look. "],
	tools: [{ id: "s1", name: "web_search", input: { query: "weather" } }],
});
for (const [kind, model, rounds] of [
	["ahead", groq(false), [patient]],
	["between", groq(true), [LOOK, patient, LOOK, silence()]],
	["between-at-once", groq(true), [patient]],
]) {
	const turns = talk(model, { tools: [SEARCH] });
	for (const [way, asked] of [
		["whole", turns],
		["stream", turns.map((turn) => ({ ...turn, stream: true }))],
	]) {
		leave(`searched/${kind}/${way}`, asked, {
			...cold,
			upstream: searching(rounds),
			after: { ms: 2000 },
			settleMs: 2500,
		});
	}
}

// Models that cost nothing, and those a customer added --------------------------------------------
const { chat: free } = casesWith({
	env: "free",
	tenant: "free_plain",
	coldOnly: true,
});
free(
	"canceled/free",
	{ ...ASK, model: "glm-4.5-flash" },
	{ upstream: silence(), hangUpAfter: { ms: 700 }, settleMs: 1500 },
);
const { chat: own } = casesWith({
	env: "openai",
	tenant: "custom_own",
	coldOnly: true,
});
for (const model of ["acme/m", "acme/priced"]) {
	const options = { hangUpAfter: { ms: 700 }, settleMs: 1500 };
	own(
		`canceled/custom/${model}/whole`,
		{ ...ASK, model },
		{ ...options, upstream: silence() },
	);
	own(
		`canceled/custom/${model}/stream`,
		{ messages: [HELLO], model, stream: true },
		{ ...options, upstream: halt({}, 3) },
	);
}
