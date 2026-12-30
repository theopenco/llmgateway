// Requests that add tools in the middle of a conversation (`loads_tools`), for every part that records bodies.
const user = (content, ...loads) => ({ role: "user", content, ...add(loads) });
const said = (content, ...loads) => ({
	role: "assistant",
	content,
	...add(loads),
});
const system = (content, ...loads) => ({
	role: "system",
	content,
	...add(loads),
});
const result = (id, content, ...loads) => ({
	role: "tool",
	tool_call_id: id,
	content,
	...add(loads),
});
const calls = (names, ...loads) => ({
	role: "assistant",
	content: null,
	tool_calls: names.map((name, at) => ({
		id: `${name}_${at}`,
		type: "function",
		function: { name, arguments: '{"a":1}' },
	})),
	...add(loads),
});
const add = (names) => (names.length > 0 ? { loads_tools: names } : {});
const tool = (name, more = {}, own = {}) => ({
	type: "function",
	function: {
		name,
		description: `Does "${name}"`,
		parameters: { type: "object", properties: { a: { type: "number" } } },
		...own,
	},
	...more,
});
const marked = (ttl) => ({
	cache_control: { type: "ephemeral", ...(ttl && { ttl }) },
});
const forced = (name) => ({
	tool_choice: { type: "function", function: { name } },
});
const FINDER = {
	type: "tool_search",
	tool_search_type: "tool_search_tool_bm25_20251119",
};
const FETCHER = { type: "web_fetch", web_fetch_type: "web_fetch_20250910" };

const ABC = [tool("a"), tool("b"), tool("c")];
const talk = [user("Hi"), said("Hello", "b"), user("Go")];

/** Each a name and a request without its model. */
export const named = [
	["loads", { messages: talk, tools: ABC }],
	["loads all", { messages: talk, tools: [tool("b")] }],
	["loads at the end", { messages: [user("Hi", "a", "c")], tools: ABC }],
	[
		"loads at the end of all",
		{ messages: [user("Hi", "c", "a", "b")], tools: ABC },
	],
	[
		"loads twice",
		{
			messages: [
				user("Hi", "b", "b"),
				said("Yes", "a", "b"),
				user("Go", "a", "c"),
			],
			tools: ABC,
		},
	],
	[
		"loads before all other keys",
		{
			messages: [
				{ loads_tools: ["a"], content: "Hi", role: "user", name: "n" },
			],
			tools: ABC,
		},
	],
	[
		"loads an empty list",
		{ messages: [{ role: "user", content: "Hi", loads_tools: [] }] },
	],
	["loads the unknown", { messages: [user("Hi", "z", "")], tools: ABC }],
	["loads without tools", { messages: [user("Hi", "a")] }],
	["loads with an empty tool list", { messages: [user("Hi", "a")], tools: [] }],
	["loads the forced one", { messages: talk, tools: ABC, ...forced("b") }],
	[
		"loads beside the forced one",
		{ messages: talk, tools: ABC, ...forced("a") },
	],
	[
		"loads with choice none",
		{ messages: talk, tools: ABC, tool_choice: "none" },
	],
	[
		"loads with choice required",
		{ messages: talk, tools: [tool("b")], tool_choice: "required" },
	],
	[
		"loads with choice auto",
		{ messages: talk, tools: [tool("b")], tool_choice: "auto" },
	],
	[
		"loads all, not parallel",
		{ messages: talk, tools: [tool("b")], parallel_tool_calls: false },
	],
	[
		"loads the unknown, not parallel",
		{ messages: [user("Hi", "z")], parallel_tool_calls: false },
	],
	[
		"loads and calls",
		{
			messages: [
				user("Hi", "a"),
				calls(["a", "c"]),
				result("a_0", "1", "b"),
				result("c_1", "2", "a", "c"),
				calls(["b", "a"], "b"),
				result("b_0", "3"),
				result("a_1", "4"),
				user("Go", "c"),
			],
			tools: ABC,
		},
	],
	[
		"loads what the turn calls",
		{
			messages: [user("Hi"), calls(["a"], "a", "b"), result("a_0", "1")],
			tools: ABC,
		},
	],
	[
		"loads on an empty turn",
		{
			messages: [
				user("Hi", "a"),
				said("", "b"),
				said(null, "a", "c"),
				user("Go"),
			],
			tools: ABC,
		},
	],
	[
		"loads on an empty first turn",
		{ messages: [said("", "b"), user("Go")], tools: ABC },
	],
	[
		"loads on empty content",
		{
			messages: [
				user("Hi"),
				said("Hello"),
				user([], "a"),
				user("", "b"),
				user("Go"),
			],
			tools: ABC,
		},
	],
	[
		"loads on the system prompt",
		{ messages: [system("Be brief", "a"), user("Hi", "b")], tools: ABC },
	],
	[
		"loads on late system messages",
		{
			messages: [
				system("Be brief"),
				user("Hi"),
				system("S", "a"),
				said("Hello"),
				system("T", "b"),
				user("Go"),
				system("U", "c"),
			],
			tools: ABC,
		},
	],
	[
		"loads between results",
		{
			messages: [
				user("Hi"),
				calls(["a", "b"]),
				result("a_0", "1", "c"),
				system("S", "a"),
				result("b_1", "2"),
				said("Done", "b"),
				said("Really", "a"),
			],
			tools: ABC,
		},
	],
	[
		"loads before the answer goes on",
		{ messages: [user("Hi"), said("The", "a")], tools: ABC },
	],
	[
		"loads with all fields",
		{
			messages: talk,
			tools: [
				tool("a", { defer_loading: true, ...marked() }),
				tool(
					"b",
					{
						allowed_callers: ["direct"],
						eager_input_streaming: true,
						defer_loading: true,
						...marked("1h"),
					},
					{ strict: true, description: undefined, parameters: undefined },
				),
				tool("c", { eager_input_streaming: false, ...marked("5m") }),
			],
		},
	],
	[
		"loads all with a tool search",
		{ messages: talk, tools: [FINDER, tool("b")], tool_choice: "auto" },
	],
	[
		"loads all with a web fetch",
		{ messages: talk, tools: [tool("b", {}, { strict: true }), FETCHER] },
	],
	[
		"loads one of two with a name",
		{ messages: talk, tools: [tool("b"), tool("b", {}, { description: "2" })] },
	],
	[
		"loads on native blocks",
		{
			messages: [
				user("Hi"),
				{
					...said(null, "a"),
					anthropic_native_blocks: [
						{ type: "server_tool_use", id: "s", name: "x", input: {} },
					],
				},
				user("Go"),
			],
			tools: ABC,
		},
	],
	[
		"loads on unnamed calls",
		{
			messages: [
				user("Hi"),
				calls([""], "a"),
				result("_0", "1", "b"),
				user("Go"),
			],
			tools: ABC,
		},
	],
	[
		"loads with a schema and an effort",
		{
			messages: talk,
			tools: ABC,
			reasoning_effort: "high",
			response_format: {
				type: "json_schema",
				json_schema: { name: "s", schema: { type: "object" } },
			},
		},
	],
];

/** A small generator of its own, so that every run makes the same conversations. */
function dice(seed) {
	let state = seed;
	return (sides) => {
		state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
		return (state >> 8) % sides;
	};
}

/** The `index`th conversation by chance, with every kind of turn. `signer` is who thought, if anybody did. */
export function random(index, signer) {
	const roll = dice(index * 6007 + 29);
	const pick = (list) => list[roll(list.length)];
	const names = ["a", "b", "c", "d"];
	const loads = () =>
		roll(5) < 2
			? {
					loads_tools: Array.from({ length: roll(4) }, () =>
						pick([...names, ...names, "z"]),
					),
				}
			: {};
	const text = () => pick(["Hi", "One\ntwo.", "Go on", " ", ""]);
	const parts = () =>
		Array.from({ length: roll(3) }, () => ({
			type: "text",
			text: text(),
			...(roll(6) === 0 && marked(pick([undefined, "5m", "1h"]))),
		}));
	const content = () => (roll(4) === 0 ? parts() : text());
	const thoughts = () =>
		signer && roll(4) === 0
			? {
					reasoning_details: [
						{
							type: "reasoning.text",
							text: "Hm",
							signature: `${signer}:c2lnbmF0dXJl`,
							format: "anthropic-claude-v1",
							index: 0,
						},
					],
				}
			: {};
	const messages = [];
	let count = 0;
	for (let left = 1 + roll(8); left > 0; left--) {
		const kind = roll(10);
		if (kind < 2) {
			messages.push({
				role: pick(["system", "system", "developer"]),
				content: content(),
				...loads(),
			});
		} else if (kind < 5) {
			messages.push({ role: "user", content: content(), ...loads() });
		} else if (kind < 7) {
			messages.push({
				role: "assistant",
				content: pick([null, text(), text(), parts()]),
				...thoughts(),
				...(roll(8) === 0 && {
					message_items: [
						{ text: "Well", phase: "commentary" },
						{ text: "So", phase: "final_answer" },
					],
				}),
				...(roll(8) === 0 && {
					anthropic_native_blocks: [
						{ type: "server_tool_use", id: "s", name: "x", input: {} },
					],
				}),
				...loads(),
			});
		} else {
			const own = Array.from({ length: 1 + roll(3) }, () => ({
				id: `call_${count++}`,
				type: "function",
				function: {
					name: roll(12) === 0 ? "" : pick([...names, "gone"]),
					arguments: '{"a":1}',
				},
			}));
			messages.push({
				role: "assistant",
				content: pick([null, "", text()]),
				tool_calls: own,
				...thoughts(),
				...loads(),
			});
			for (const { id } of own) {
				if (roll(6) === 0) {
					messages.push({
						role: pick(["system", "user"]),
						content: text(),
						...loads(),
					});
				}
				messages.push({
					role: "tool",
					tool_call_id: id,
					content: content(),
					...(roll(8) === 0 && {
						tool_result_cache_control: marked().cache_control,
					}),
					...loads(),
				});
			}
		}
	}
	if (roll(4) !== 0) {
		messages.push({ role: "user", content: "Go", ...loads() });
	}
	const tools = names
		.filter(() => roll(3) !== 0)
		.map((name) =>
			tool(
				name,
				{
					...(roll(6) === 0 && { defer_loading: roll(2) === 0 }),
					...(roll(6) === 0 && { allowed_callers: ["direct"] }),
					...(roll(6) === 0 && { eager_input_streaming: roll(2) === 0 }),
					...(roll(5) === 0 && marked(pick([undefined, "5m", "1h"]))),
				},
				{ ...(roll(5) === 0 && { strict: roll(2) === 0 }) },
			),
		);
	if (tools.length > 0 && roll(9) === 0) {
		tools.push(tool(pick(names), {}, { description: "Once more" }));
	}
	if (roll(9) === 0) {
		tools.splice(roll(tools.length + 1), 0, pick([FINDER, FETCHER]));
	}
	return {
		messages,
		...((tools.length > 0 || roll(2) === 0) && { tools }),
		...(roll(3) === 0 && {
			tool_choice: pick([
				...["auto", "none", "required"],
				forced(pick(names)).tool_choice,
			]),
		}),
		...(roll(3) === 0 && { parallel_tool_calls: roll(3) === 0 }),
		...(roll(4) === 0 && {
			reasoning_effort: pick(["none", "low", "high"]),
		}),
		...(roll(3) === 0 && { stream: true }),
	};
}
