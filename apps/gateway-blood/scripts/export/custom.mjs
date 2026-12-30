/**
 * What `src/custom.blood` has to know about providers that organizations add themselves. All of them take
 * chat completions, and TypeScript shapes a request by the name of the model alone: some rules go by how
 * the name begins, others by the family of a catalogue model with that very name.
 */
import { describe, send } from "./openai.mjs";

const { pickAutoReasoningEffort } = await import(
	new URL(
		"../../../gateway/dist/chat/tools/pick-auto-reasoning-effort.js",
		import.meta.url,
	).href
);

const { models } = await import(
	new URL("../../../../packages/models/dist/index.js", import.meta.url).href
);

/** The beginnings `prepareRequestBody` looks for. A new one shows as a name with a shape of its own below. */
const PREFIXES = ["gpt-5", "deepseek-v4", "beam-"];

const user = { role: "user", content: "u" };
const call = {
	id: "c",
	type: "function",
	function: { name: "f", arguments: "{}" },
};
const tools = [{ type: "function", function: { name: "f", parameters: {} } }];
/** Requests whose bodies tell every known rule apart. */
const PROBES = [
	{
		messages: [user],
		temperature: 0.5,
		max_tokens: 3,
		top_p: 0.5,
		stop: ["a"],
		seed: 1,
		reasoning_effort: "high",
		verbosity: "low",
		stream: true,
	},
	{
		messages: [
			{ role: "system", content: "s" },
			{ role: "developer", content: "d" },
			user,
			{ role: "assistant", content: "a", reasoning: "r" },
			user,
			{ role: "assistant", content: null, tool_calls: [call] },
			{ role: "tool", tool_call_id: "c", content: "t" },
		],
		tools,
		tool_choice: "required",
		parallel_tool_calls: false,
		reasoning_effort: "none",
		prompt_cache_key: "k",
		response_format: { type: "json_object" },
	},
];

export const mappingOf = (name) => ({
	providerId: "custom",
	externalId: name,
	inputPrice: "0",
	outputPrice: "0",
	streaming: true,
});
export const modelOf = (name) => ({
	id: name,
	name,
	family: "custom",
	providers: [mappingOf(name)],
});

const bodiesOf = async (name) =>
	JSON.stringify(
		await Promise.all(
			PROBES.map((request) => send(modelOf(name), mappingOf(name), request)),
		),
	).replaceAll(JSON.stringify(name), '"NAME"');

/** The least effort `auto` asks for, by the beginning of the name, and at the end the one for all other names. */
export function efforts() {
	const leastOf = (name) => pickAutoReasoningEffort(name, undefined, "low");
	const list = [...PREFIXES, ""].map((prefix) => [
		prefix,
		leastOf(`${prefix}probe`),
	]);
	for (const { id } of models) {
		if (list.find(([prefix]) => id.startsWith(prefix))[1] !== leastOf(id)) {
			throw new Error(
				`the effort for ${id} goes by a beginning not listed here`,
			);
		}
	}
	return list;
}

/**
 * `shapes` are wire traits without the model's name. The first is for names nothing is known about,
 * `prefixes` and `names` say who gets another; a whole name counts before its beginning.
 */
export async function shapes() {
	const known = new Map();
	const list = [];
	async function shapeOf(name) {
		const bodies = await bodiesOf(name);
		if (!known.has(bodies)) {
			// The body has the same reasoning fields whether or not the organization says that it reasons.
			const traits = await describe(modelOf(name), {
				...mappingOf(name),
				reasoning: true,
			});
			if (!traits) {
				throw new Error(`no traits for the custom model ${name}`);
			}
			known.set(bodies, list.length);
			list.push({ ...traits, model: undefined });
		}
		return known.get(bodies);
	}
	await shapeOf("probe");
	const prefixes = [];
	for (const prefix of PREFIXES) {
		prefixes.push([prefix, await shapeOf(`${prefix}probe`)]);
	}
	const names = {};
	for (const { id } of models) {
		const expected = prefixes.find(([prefix]) => id.startsWith(prefix));
		const shape = await shapeOf(id);
		if (shape !== (expected?.[1] ?? 0)) {
			names[id] = shape;
		}
	}
	return { shapes: list, prefixes, names };
}
