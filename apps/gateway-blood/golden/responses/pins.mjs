// Runs reasoning-credential-pin.ts over made-up conversations and pins, with Redis replaced by a table,
// and records which keys it asks for, what it writes and which messages it leaves over.
import { user } from "./cases.mjs";

const { WT } = process.env;
const pinning = await import(
	`${WT}/apps/gateway/dist/chat/tools/reasoning-credential-pin.js`
);
const { redisClient } = await import(`${WT}/packages/cache/dist/index.js`);

const ORGANIZATION = "org";
const OWN = {
	provider: "openai",
	apiKeyHash: "hash",
	source: "env",
	envVarName: "LLM_OPENAI_API_KEY",
};
const ROW = {
	provider: "azure",
	apiKeyHash: "h1",
	source: "managed",
	providerKeyId: "key-1",
};
const sealed = (data, more = {}) => ({
	type: "reasoning.encrypted",
	data,
	format: "openai-responses-v1",
	...more,
});
const turn = (details, more = {}) => ({
	role: "assistant",
	content: null,
	reasoning_details: details,
	...more,
});
const call = (id, signature) => ({
	id,
	type: "function",
	...(signature && {
		extra_content: { google: { thought_signature: signature } },
	}),
	function: { name: "f", arguments: "{}" },
});

const conversations = {
	mixed: [
		user("a"),
		turn(
			[sealed("p1", { id: "rs_0a" }), { type: "reasoning.text", text: "t" }],
			{
				content: "one",
			},
		),
		turn([sealed("p2", { id: "rs_0b" })]),
		turn([sealed("p3"), sealed("p1")], {
			tool_calls: [call("c1"), call("c2")],
		}),
		{ role: "tool", content: "r", tool_call_id: "c1" },
		turn([sealed("p4", { format: "other" })], { content: "" }),
		turn([sealed("p5")], { content: "" }),
		turn([sealed("p6")], { content: [{ type: "text", text: " " }] }),
		user("b"),
	],
	google: [
		user("a"),
		turn(
			[
				{
					type: "reasoning.text",
					format: "google-gemini-v1",
					signature: "s1",
				},
			],
			{
				content: [
					{
						type: "text",
						text: "x",
						extra_content: { google: { thought_signature: "s2" } },
					},
				],
				tool_calls: [call("g1", "s3"), call("g2")],
			},
		),
		user("b"),
	],
	long: [
		user("a"),
		...Array.from({ length: 40 }, (_, i) =>
			turn([sealed(`a${i}`), sealed(`b${i}`)], { tool_calls: [call(`t${i}`)] }),
		),
		user("b"),
	],
	plain: [user("a"), { role: "assistant", content: "x" }, user("b")],
};
const pinTables = {
	none: {},
	own: { p1: OWN, p2: OWN, p3: OWN, p5: OWN, p6: OWN },
	foreign: {
		p1: { ...OWN, apiKeyHash: "other" },
		p2: OWN,
		p3: { ...OWN, provider: "azure" },
		p5: { rejected: true },
		p6: { rejected: true },
	},
	rotated: {
		p1: { ...ROW, apiKeyHash: "h2" },
		p2: { ...ROW, providerKeyId: "key-2" },
		p3: { ...ROW, providerKeyId: undefined },
	},
};
const ERRORS = [
	"The encrypted content for item rs_0b could not be verified.",
	"invalid_encrypted_content xrs_0a rs_ rs_0a1",
	"rs_0a",
];

let table = {};
let asked = [];
let written = [];
redisClient.mget = async (keys) => {
	asked = keys;
	return keys.map((key) => table[key] ?? null);
};
redisClient.pipeline = () => {
	const commands = {
		expire: (key) => written.push(["expire", key]),
		set: (key, value) => written.push(["set", key, value]),
		exec: async () => [],
	};
	return commands;
};
const during = async (work) => {
	asked = [];
	written = [];
	const result = await work();
	return { result, asked, written };
};

export async function recordPins() {
	const cases = [];
	for (const [name, messages] of Object.entries(conversations)) {
		const lookup = await during(
			async () => await pinning.lookupReasoningPin(ORGANIZATION, messages),
		);
		const stripped = pinning.stripAccountBoundReasoning(messages);
		const replays = [];
		for (const [pins, entries] of Object.entries(pinTables)) {
			table = Object.fromEntries(
				Object.entries(entries).map(([payload, pin]) => [
					pinning.pinKey(ORGANIZATION, `data:${payload}`),
					JSON.stringify(pin),
				]),
			);
			for (const credential of [OWN, ROW]) {
				const replay = await during(
					async () =>
						await pinning.stripForeignReasoning(
							ORGANIZATION,
							messages,
							credential,
						),
				);
				const rejections = [];
				for (const error of ERRORS) {
					const { written: marked } = await during(async () => {
						await pinning.rememberRejectedReasoning(
							ORGANIZATION,
							messages,
							credential,
							error,
						);
					});
					rejections.push({ error, marked: marked.map(([, key]) => key) });
				}
				replays.push({
					pins,
					table: Object.entries(table).map(([key, value]) => ({ key, value })),
					credential,
					asked: replay.asked,
					refreshed: replay.written.map(([, key]) => key),
					messages: JSON.stringify(replay.result.messages),
					stripped: replay.result.stripped,
					rejections,
				});
			}
		}
		table = {};
		cases.push({
			name,
			messages: JSON.stringify(messages),
			conversation: lookup.asked,
			bare: JSON.stringify(stripped.messages),
			replays,
		});
	}
	return cases;
}
