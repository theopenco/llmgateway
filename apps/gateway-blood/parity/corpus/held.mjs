// held/*: what a provider sends before the client can read anything. The gateway keeps it to itself, so
// that the request can still go elsewhere when an error follows.
import { stream } from "../lib/answers.mjs";
import { casesWith } from "../lib/cases.mjs";
import { speak } from "../lib/formats.mjs";

const { chat } = casesWith({ env: "all" });

const sse = ([type, data = {}]) =>
	`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
const textOf = (events) => events.map(sse).join("");

const thought = { id: "rs_parity0001", type: "reasoning", summary: [] };
const response = (more) => ({
	response: { id: "resp_parity0001", object: "response", error: null, ...more },
});
const inPart = { item_id: thought.id, output_index: 0, summary_index: 0 };
const part = { type: "summary_text", text: "" };
const block = (index, type, more) => [
	"content_block_start",
	{ index, content_block: { type, ...more } },
];

/** What comes one after the other, by the model that is asked. */
const STAGES = {
	"anthropic/claude-haiku-4-5": {
		pinged: [["ping"]],
		counted: [
			[
				"message_start",
				{
					message: {
						id: "msg_parity0001",
						type: "message",
						role: "assistant",
						content: [],
						model: "claude",
						stop_reason: null,
						stop_sequence: null,
						usage: {
							input_tokens: 25,
							cache_creation_input_tokens: 0,
							cache_read_input_tokens: 40,
							output_tokens: 3,
						},
					},
				},
			],
		],
		thinking: [block(0, "thinking", { thinking: "", signature: "" })],
		thought: [["content_block_stop", { index: 0 }]],
		writing: [block(1, "text", { text: "" })],
		calling: [
			block(2, "tool_use", {
				id: "toolu_parity1",
				name: "get_time",
				input: {},
			}),
		],
	},
	"openai/gpt-5.2": {
		created: [["response.created", response({ status: "in_progress" })]],
		queued: [["response.queued", response({ status: "queued" })]],
		thinking: [
			["response.output_item.added", { output_index: 0, item: thought }],
			["response.reasoning_summary_part.added", { ...inPart, part }],
		],
		thought: [
			["response.reasoning_summary_text.done", { ...inPart, text: "" }],
			["response.reasoning_summary_part.done", { ...inPart, part }],
			["response.output_item.done", { output_index: 0, item: thought }],
		],
		sealed: [
			[
				"response.output_item.done",
				{
					output_index: 1,
					item: { ...thought, encrypted_content: "gAAAAAparity" },
				},
			],
		],
	},
};
const ERRORS = {
	overloaded: { type: "overloaded_error", message: "Overloaded" },
	wrong: { type: "invalid_request_error", message: "This cannot be." },
	filtered: { message: "rejected: content_policy_violation" },
};
const failing = (error) => [["error", { error }]];

for (const [model, stages] of Object.entries(STAGES)) {
	const [provider, bare] = model.split("/");
	const asked = { model, stream: true };
	const events = [];
	for (const [stage, more] of Object.entries(stages)) {
		events.push(...more);
		const begun = textOf(events);
		const group = `held/${provider}/${stage}`;
		for (const [name, error] of Object.entries(ERRORS)) {
			const failed = stream(begun + textOf(failing(error)));
			chat(`${group}/${name}`, asked, { upstream: [failed, speak()] });
			chat(
				`${group}/${name}-everywhere`,
				{ model: bare, stream: true },
				{ upstream: failed, timeoutMs: 30_000 },
			);
		}
		const quiet = stream(begun, { holdMs: 1500 });
		chat(`${group}/client-leaves`, asked, {
			upstream: quiet,
			hangUpAfter: { ms: 400 },
		});
		chat(`${group}/ends`, asked, { upstream: [stream(begun), speak()] });
		chat(`${group}/breaks`, asked, {
			upstream: [stream(begun, { cutAfter: begun.length }), speak()],
		});
	}
	const all = textOf(events.slice(0, 3));
	// Longer than the gateway waits for the next event.
	const late = stream(all, { holdMs: 4000 });
	chat(`held/${provider}/late`, asked, {
		upstream: [late, speak()],
		timeoutMs: 30_000,
	});
	chat(`held/${provider}/late-everywhere`, asked, {
		upstream: late,
		timeoutMs: 40_000,
	});
}

// A provider can tell the whole request again before it says anything.
const echo = (kilobytes) =>
	textOf([
		[
			"response.created",
			response({ instructions: "é".repeat(kilobytes * 512) }),
		],
	]);
for (const kilobytes of [200, 300, 3000, 4200]) {
	const told = echo(kilobytes);
	const group = `held/echo/${kilobytes}k`;
	const asked = { model: "openai/gpt-5.2", stream: true };
	chat(`${group}/overloaded`, asked, {
		upstream: [stream(told + textOf(failing(ERRORS.overloaded))), speak()],
	});
	chat(`${group}/client-leaves`, asked, {
		upstream: stream(told, { holdMs: 1500 }),
		hangUpAfter: { ms: 600 },
	});
}

// Lines behind the data belong to the event as well.
chat(
	"held/lines-behind/overloaded",
	{ model: "anthropic/claude-haiku-4-5", stream: true },
	{
		upstream: [
			stream(
				textOf(failing(ERRORS.overloaded)).replace("\n\n", "\nid: 5\n\n"),
				{ holdMs: 1000 },
			),
			speak(),
		],
	},
);
// Nothing of Amazon's is held, and nothing after a line that makes no sense.
const headers = { "content-type": "application/vnd.amazon.eventstream" };
for (const [name, model, begun, options] of [
	["amazon", "aws-bedrock/mistral-large-2512", "", { headers }],
	["no-json", "anthropic/claude-haiku-4-5", "data: not json\n\n", {}],
]) {
	const asked = { model, stream: true };
	chat(`held/${name}/breaks`, asked, {
		upstream: [stream(begun, { ...options, cutAfter: begun.length }), speak()],
	});
	chat(`held/${name}/late`, asked, {
		upstream: [stream(begun, { ...options, holdMs: 4000 }), speak()],
		timeoutMs: 30_000,
	});
}

// Events without an empty line between them are one event, and that is no JSON.
const tight = textOf([["ping"], ["ping"]]).replaceAll("\n\n", "\n");
chat(
	"held/no-empty-lines/overloaded",
	{ model: "anthropic/claude-haiku-4-5", stream: true },
	{
		upstream: [stream(tight + textOf(failing(ERRORS.overloaded))), speak()],
	},
);
