// Requests with `x-debug: true`: their log rows say what went in and out, word for word.
import {
	chunks,
	completion,
	events,
	reply,
	silence,
	stream,
} from "../lib/answers.mjs";
import { casesWith, CLOCK, WEATHER } from "../lib/cases.mjs";
import {
	fail,
	failInside,
	REASONING,
	sayNothing,
	speak,
	TOOL_CALLS,
} from "../lib/formats.mjs";
import { textRoutes } from "../lib/providers.mjs";
import { ANSWERS, first as drawnBy, good, serving } from "./drawings.mjs";

const LOOKED = { headers: { "x-debug": "true" }, coldOnly: true };
const alone = casesWith({ env: "openai", model: "gpt-4o-mini", ...LOOKED });
const among = (model) => casesWith({ env: "all", model, ...LOOKED });

alone.both("looked-into/plain", { temperature: 0.5, unknown: { 2: 1, 1: 2 } });
alone.both("looked-into/no-retention", {}, { tenant: "noretention" });
alone.both("looked-into/kept", {}, { tenant: "caching", warmUp: 1 });
alone.both(
	"looked-into/not-asked",
	{},
	{ headers: { "x-debug": "1" }, coldOnly: true },
);
alone.both("looked-into/halves", {
	messages: [{ role: "user", content: "half \ud83d of it" }],
});
alone.chat(
	"looked-into/refusal",
	{},
	{
		upstream: reply(
			completion({
				extra: {
					choices: [
						{
							index: 0,
							message: { role: "assistant", content: "Well.", refusal: "No." },
							finish_reason: "stop",
						},
					],
				},
			}),
		),
	},
);

for (const provider of [
	"anthropic",
	"google-ai-studio",
	"google-vertex",
	"aws-bedrock",
	"openai",
	"novita",
]) {
	const { model } = textRoutes.find(
		(route) =>
			route.provider === provider &&
			route.mapping.tools &&
			(provider !== "openai" || route.mapping.supportsResponsesApi),
	);
	const { both } = among(`${provider}/${model.id}`);
	both(
		`looked-into/of/${provider}`,
		{ tools: [WEATHER, CLOCK] },
		{ upstream: speak({ reasoning: REASONING, tools: TOOL_CALLS }) },
	);
	both(
		`looked-into/refused-by/${provider}`,
		{},
		{ upstream: fail(400), expect: undefined },
	);
	both(
		`looked-into/failed-by/${provider}`,
		{},
		{ upstream: fail(500), expect: undefined, poisons: true },
	);
	both(
		`looked-into/failed-inside/${provider}`,
		{},
		{ upstream: failInside(500), expect: undefined, poisons: true },
	);
	both(
		`looked-into/silent/${provider}`,
		{},
		{ upstream: sayNothing(), expect: undefined, poisons: true },
	);
	among(`${provider}/${model.id}`).chat(
		`looked-into/broken-off/${provider}`,
		{ stream: true },
		{
			upstream: speak(
				{},
				{ breakWith: { after: 4, status: 500, message: "It broke" } },
			),
			poisons: true,
		},
	);
}

const words = events(chunks());
alone.chat(
	"looked-into/cut-stream",
	{ stream: true },
	{ upstream: stream(words, { cutAfter: 900 }), poisons: true },
);
alone.chat(
	"looked-into/ended-stream",
	{ stream: true },
	{
		upstream: stream(words.slice(0, words.indexOf("\n\n", 900) + 2)),
		poisons: true,
	},
);
alone.chat(
	"looked-into/cut-answer",
	{},
	{ upstream: reply(completion(), { cutAt: 60 }), poisons: true, expect: 502 },
);
alone.chat(
	"looked-into/no-json",
	{},
	{ upstream: reply("not json"), poisons: true, expect: 502 },
);
for (const stream of [false, true]) {
	alone.chat(
		`looked-into/left${stream ? "-stream" : ""}`,
		{ stream },
		{ upstream: silence(), hangUpAfter: { ms: 1500 }, settleMs: 4000 },
	);
}
const [first, ...rest] = chunks();
const LONG = "x".repeat(300_000);

// A provider that says by its finish reason that it gave up. For "error" TypeScript has words of its own.
for (const finish of ["error", "abort"]) {
	alone.both(
		`looked-into/gave-up/${finish}`,
		{},
		{
			upstream: speakUntil(finish),
			expect: undefined,
			poisons: true,
		},
	);
}

function speakUntil(finish) {
	return (call) =>
		(call.json.stream
			? stream(events(chunks({ finish })))
			: reply(completion({ choice: { finish_reason: finish } })))(call);
}

// A filter that steps in counts as the end of the answer. The row has its error as the provider wrote it, the client not.

// A picture that never came, of a provider whose stream the gateway reads whole.
among(drawnBy("openai")).both(
	"looked-into/undrawn",
	{},
	{ upstream: stream("data: [DONE]\n\n"), expect: undefined, poisons: true },
);
for (const provider of Object.keys(ANSWERS)) {
	among(drawnBy(provider)).both(
		`looked-into/drawn-by/${provider}`,
		{},
		{ upstream: serving(good(provider)) },
	);
}

const STEPS_IN = {
	id: "chatcmpl-parity0002",
	error: {
		code: "data_inspection_failed",
		message: "Input data may contain inappropriate content.",
		param: null,
		type: "data_inspection_failed",
	},
};
for (const [name, after] of [
	["at-once", 0],
	["later", 5],
]) {
	alone.chat(
		`looked-into/filtered-${name}`,
		{ stream: true },
		{ upstream: stream(events([...chunks().slice(0, after), STEPS_IN])) },
	);
}

alone.chat(
	"looked-into/long-stream",
	{ stream: true },
	{
		upstream: stream(
			events([
				first,
				...Array.from({ length: 5 }, () => ({
					...rest[0],
					choices: [
						{ index: 0, delta: { content: LONG }, finish_reason: null },
					],
				})),
				...rest.slice(1),
			]),
			{ size: 100_000 },
		),
	},
);
