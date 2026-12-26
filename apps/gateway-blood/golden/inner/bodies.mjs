/**
 * Records the bodies TypeScript sends for chats with what only the gateway's other endpoints and Claude Code ask for:
 * Anthropic's own blocks from earlier turns, markers on results, safeguards, tools without `strict`.
 *   TESTDATA=<folder> CATALOGUE=<catalogue.json> node golden/inner/bodies.mjs
 * GOLDEN_SCALE=20 GOLDEN_SEED=7 makes twenty times as many random conversations. Do not commit those.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { transportOf } from "../../scripts/export/search.mjs";

const load = async (path) =>
	await import(new URL(`../../../../${path}`, import.meta.url).href);
const { prepareRequestBody } = await load("packages/actions/dist/index.js");
const { completionsRequestSchema } = await load(
	"apps/gateway/dist/chat/schemas/completions.js",
);
const { foldAssistantRefusals } = await load(
	"apps/gateway/dist/chat/tools/fold-assistant-refusals.js",
);
const {
	applyAnthropicSafeguards,
	extractAnthropicSafeguards,
	isSafeguardBeta,
	mappingSupportsAnthropicSafeguards,
} = await load("apps/gateway/dist/chat/tools/anthropic-safeguards.js");
const { models } = await load("packages/models/dist/index.js");
const { logger } = await load("packages/logger/dist/index.js");
logger.warn = () => {};
logger.error = () => {};

const catalogue = JSON.parse(readFileSync(process.env.CATALOGUE, "utf8"));
const scale = Number(process.env.GOLDEN_SCALE ?? 1);
let seed = Number(process.env.GOLDEN_SEED ?? 1);
const random = () => {
	seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
	return seed / 2_147_483_648;
};
const pick = (list) => list[Math.floor(random() * list.length)];
const maybe = (chance, value) => (random() < chance ? value : {});

const MARKERS = [
	{ type: "ephemeral" },
	{ type: "ephemeral", ttl: "5m" },
	{ type: "ephemeral", ttl: "1h" },
];
const marked = (chance) => maybe(chance, { cache_control: pick(MARKERS) });
const LONG = "word ".repeat(1200);
const text = () =>
	pick(["hi", 'a "quoted" line\n', "é", " ", "", LONG, "42", "true"]);
const parts = (chance) =>
	Array.from({ length: Math.floor(random() * 3) }, () => ({
		type: "text",
		text: text(),
		...marked(chance),
	}));
let ids = 0;
const FINDER = "tool_search_tool_regex";

/** A call of a tool that ran at Anthropic, mostly with its result. */
function ran() {
	const id = random() < 0.95 ? `srvtoolu_${ids++}` : undefined;
	const name = pick(["web_search", "web_fetch", FINDER, "code_execution"]);
	const kind =
		name === FINDER ? "tool_search_tool_result" : `${name}_tool_result`;
	return [
		{
			type: "server_tool_use",
			...(id && { id }),
			name,
			input: pick([{}, { query: "q", 2: 1, 1: 2 }, { url: "u" }]),
			...marked(0.15),
		},
		...(random() < 0.85
			? [
					{
						...marked(0.15),
						type: kind,
						tool_use_id: random() < 0.95 ? id : "other",
						content: pick([[], [{ type: "x", encrypted_content: "e" }], {}]),
					},
				]
			: []),
	];
}

function answer(calls) {
	return {
		role: "assistant",
		content: pick([text(), text(), parts(0.2), null]),
		...maybe(0.6, {
			anthropic_native_blocks: Array.from(
				{ length: Math.floor(random() * 3) },
				ran,
			)
				.flat()
				.concat(random() < 0.1 ? [{ type: "text", text: "own" }] : []),
		}),
		...maybe(0.1, { refusal: pick(["no", " ", null]) }),
		...(calls.length > 0 && {
			tool_calls: calls.map((id) => ({
				id,
				type: "function",
				function: { name: "f", arguments: pick(["", "{}", '{"a":1}']) },
			})),
		}),
	};
}

function conversation() {
	const messages = [];
	if (random() < 0.4) {
		messages.push({ role: "system", content: pick([text(), parts(0.4)]) });
	}
	messages.push({ role: "user", content: pick([text(), parts(0.3)]) });
	for (let turn = Math.floor(random() * 4); turn > 0; turn--) {
		const calls = Array.from(
			{ length: Math.floor(random() * 3) },
			() => `call_${ids++}`,
		);
		messages.push(answer(calls));
		for (const id of calls) {
			messages.push({
				role: "tool",
				tool_call_id: id,
				content: pick([text(), parts(0.3)]),
				...maybe(0.3, { tool_result_cache_control: pick(MARKERS) }),
				...maybe(0.4, {
					anthropic_native_blocks: pick([
						[],
						[
							{ type: "tool_reference", tool_name: "f", ...marked(0.3) },
							{ type: "text", text: "x", ...marked(0.4) },
						],
					]),
				}),
			});
		}
		if (random() < 0.8) {
			messages.push({ role: "user", content: pick([text(), parts(0.3)]) });
		}
	}
	return messages;
}

const tool = (name, strict) => ({
	type: "function",
	function: {
		name,
		parameters: { type: "object", properties: {} },
		...(strict !== undefined && { strict }),
	},
});
const review = (
	betas,
	safeguards = [{ type: "auto_mode", rules: [1e21] }],
) => ({
	anthropic_safeguards: { safeguards, betas },
});
const BETA = "dangerous-tool-use-2026-09-01";
const hello = [{ role: "user", content: "hi" }];
const schema = {
	response_format: {
		type: "json_schema",
		json_schema: {
			name: "s",
			schema: { type: "object", properties: { a: { type: "string" } } },
		},
	},
};
const FIXED = [
	{ messages: hello, tools: [tool("a"), tool("b", true), tool("c", false)] },
	{ messages: hello, ...review([BETA]) },
	{ messages: hello, ...review([BETA, "other", BETA]), stream: true },
	{ messages: hello, ...review(["auto-mode-classifier-2026-13-99", BETA]) },
	{ messages: hello, ...review([`${BETA}1`, ` ${BETA}`, "x"]) },
	{ messages: hello, ...review([BETA]), ...schema },
	{ messages: hello, ...review([BETA]), reasoning: { max_tokens: 2000 } },
	{
		messages: hello,
		...review([BETA]),
		tools: [{ ...tool("a", true), eager_input_streaming: true }],
		stream: true,
	},
];
const requests = [
	...FIXED,
	...Array.from({ length: 48 * scale }, () => ({ messages: conversation() })),
];

/** One mapping for each way a conversation is written down. */
const WANTED = [
	["anthropic", "anthropic"],
	["vertex-anthropic", "anthropic"],
	["azure-anthropic", "anthropic"],
	["aws-bedrock", "anthropic"],
	["aws-bedrock", "converse"],
	["openai", "responses"],
	["google-ai-studio", "google"],
	["deepinfra", "openai"],
];
const labels = new Set();
const chosen = WANTED.map(([provider, wire]) => {
	for (const model of catalogue.models) {
		for (const mapping of model.providers) {
			if (
				!labels.has(`${provider}/${model.id}`) &&
				mapping.native &&
				mapping.providerId === provider &&
				mapping.wire === wire &&
				mapping.tools &&
				(!mapping.jsonOutputSchema || mapping.wire !== "openai") &&
				!mapping.region &&
				(mapping.wire !== "converse" ||
					mapping.externalId.startsWith("anthropic."))
			) {
				labels.add(`${provider}/${model.id}`);
				return { model, mapping };
			}
		}
	}
	throw new Error(`no ${provider} mapping over ${wire}`);
});

/** The mapping as TypeScript has it, of which the catalogue holds what Blood needs. */
const ownMapping = (model, mapping) =>
	models
		.find(({ id }) => id === model.id)
		.providers.find(
			({ providerId, externalId }) =>
				providerId === mapping.providerId && externalId === mapping.externalId,
		);

async function send({ model, mapping, own }, request, settings) {
	const copy = completionsRequestSchema.parse({
		model: model.id,
		...structuredClone(request),
	});
	const transport = transportOf(own, false);
	const body = await prepareRequestBody(
		transport,
		model.id,
		mapping.region ?? null,
		mapping.externalId,
		foldAssistantRefusals(copy.messages),
		copy.stream === true,
		copy.temperature,
		copy.max_tokens,
		copy.top_p,
		copy.frequency_penalty,
		copy.presence_penalty,
		copy.response_format,
		copy.tools,
		copy.tool_choice,
		copy.reasoning_effort,
		own.reasoning === true,
		true,
		20,
		null,
		undefined,
		undefined,
		copy.effort,
		false,
		undefined,
		copy.reasoning?.max_tokens,
		mapping.wire === "responses",
		undefined,
		undefined,
		settings.mode,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		own,
		undefined,
		settings.ttl,
		copy.parallel_tool_calls,
		undefined,
		false,
		settings.caller === "responses",
		copy.stop,
		copy.seed,
	);
	const headers = {};
	applyAnthropicSafeguards(
		mapping.providerId,
		transport,
		body,
		headers,
		extractAnthropicSafeguards(
			copy.anthropic_safeguards?.safeguards,
			copy.anthropic_safeguards?.betas.filter(isSafeguardBeta).join(","),
		),
	);
	return { body: JSON.stringify(body), betas: headers["anthropic-beta"] };
}

const SETTINGS = [
	{ mode: "auto", ttl: "5m" },
	{ mode: "auto", ttl: "1h" },
	{ mode: "passthrough", ttl: "5m" },
	{ mode: "off", ttl: "5m" },
];
const cases = [];
for (const target of chosen) {
	const { model, mapping } = target;
	const label = `${mapping.providerId}/${model.id}`;
	target.own = ownMapping(model, mapping);
	const reviews = mappingSupportsAnthropicSafeguards(target.own);
	for (const [index, request] of requests.entries()) {
		const isFixed = index < FIXED.length;
		// Where nothing of it goes, a few conversations say enough.
		if (!isFixed && !reviews && index % 6 !== 0) {
			continue;
		}
		if (
			(request.anthropic_safeguards && !reviews) ||
			(request.reasoning && !mapping.abilities.reasoningBudget)
		) {
			continue;
		}
		const settings = isFixed ? SETTINGS[0] : SETTINGS[index % 4];
		const callers = index === 0 ? ["client", "responses"] : ["client"];
		for (const caller of callers) {
			let sent;
			try {
				sent = await send(target, request, { ...settings, caller });
			} catch {
				continue;
			}
			cases.push({
				label,
				request: index,
				...settings,
				...(caller !== "client" && { caller }),
				...sent,
			});
		}
	}
}
writeFileSync(
	join(process.env.TESTDATA, "inner-bodies.json"),
	// The long text would be most of the file.
	JSON.stringify({ requests, cases }).replaceAll(LONG, "<long>"),
);
writeFileSync(
	join(process.env.TESTDATA, "inner-catalogue.json"),
	JSON.stringify({
		...catalogue,
		models: chosen.map(({ model, mapping }) => ({
			...model,
			id: model.id,
			providers: [mapping],
		})),
	}),
);
process.stdout.write(`${cases.length} bodies\n`);
process.exit(0);
