// The body the compiled TypeScript sends for every conversation of cases.mjs to every native mapping, or
// what it refuses it with. Needs catalogue.json and nothing running: the hosts of pictures are played here.
// The test data has one mapping for every way to send the conversations; with a folder every kind of mapping
// goes there instead, with all bodies in full beside it.
//   node bodies.mjs [folder]
process.env.ALLOW_INSECURE_PROVIDER_URLS = "true";
// No plans are for sale.
delete process.env.HOSTED;
delete process.env.PAID_MODE;
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { conversations, HOSTED } from "./cases.mjs";

const { WT } = process.env;
const root = WT
	? pathToFileURL(`${WT}/`)
	: new URL("../../../../", import.meta.url);
const dist = async (path) => await import(new URL(path, root).href);
const { logger } = await dist("packages/logger/dist/index.js");
for (const level of ["debug", "info", "warn", "error"]) {
	logger[level] = () => {};
}
const { models, expandAllProviderRegions } = await dist(
	"packages/models/dist/index.js",
);
const { prepareRequestBody } = await dist(
	"packages/actions/dist/prepare-request-body.js",
);
const { getProviderApiTransport, getRequestApiFormat, getUpstreamModelId } =
	await dist("packages/actions/dist/provider-api-format.js");
const { completionsRequestSchema } = await dist(
	"apps/gateway/dist/chat/schemas/completions.js",
);

globalThis.fetch = async (url) => {
	const [type, data] = HOSTED[url];
	return new Response(Buffer.from(data, "base64"), {
		headers: type ? { "content-type": type } : {},
	});
};

const LIMIT_MB = 0.002;
const messagesOf = (messages) =>
	completionsRequestSchema.parse({ model: "m", messages }).messages;

async function bodyOf(model, mapping, wire, messages) {
	const format = getRequestApiFormat(mapping, false);
	return await prepareRequestBody(
		getProviderApiTransport(mapping.providerId, format),
		model.id,
		mapping.region ?? null,
		getUpstreamModelId(
			mapping.providerId,
			model.id,
			mapping.externalId,
			mapping.region,
		),
		structuredClone(messages),
		true, // stream
		...Array.from({ length: 9 }), // sampling, format, tools, effort
		mapping.reasoning === true, // supportsReasoning
		true, // isProd
		LIMIT_MB,
		"pro",
		...Array.from({ length: 3 }), // word check, image_config, effort
		false, // imageGenerations
		...Array.from({ length: 2 }), // webSearchTool, reasoning_max_tokens
		wire === "responses",
		...Array.from({ length: 2 }), // prompt cache key, retention
		"auto",
		...Array.from({ length: 6 }), // n, tier, verbosity, cache options, session, reasoning context
		"org_probe",
		mapping,
		undefined, // reasoning_mode
		"5m",
		...Array.from({ length: 2 }), // parallel_tool_calls, web search format
		false, // forwardCacheControl
		false, // keepUnsetToolStrict
	);
}

const catalogue = JSON.parse(
	readFileSync(new URL("../../catalogue.json", import.meta.url), "utf8"),
);
const requests = conversations.map(([name, messages]) => [
	name,
	messagesOf(messages),
]);
const [folder] = process.argv.slice(2);
const kinds = new Map();
const full = [];
const answers = [];
const ways = new Set();
let count = 0;
for (const exported of catalogue.models) {
	const model = models.find(({ id }) => id === exported.id);
	const mappings = expandAllProviderRegions(model.providers);
	for (const [at, found] of exported.providers.entries()) {
		// Orders for drawings and for agents are another matter, see golden/image and parity/corpus/leftovers.mjs.
		if (!found.native || found.wire === "image" || found.wire === "agent") {
			continue;
		}
		count++;
		const { wire, wireTraits, providerId, externalId } = found;
		const own = [];
		for (const [name, messages] of requests) {
			let sent;
			try {
				const body = await bodyOf(model, mappings[at], wire, messages);
				if (body.model !== undefined) {
					body.model = "MODEL";
				}
				sent = JSON.stringify(body);
			} catch (error) {
				sent = `! ${error.message}`;
			}
			own.push(sent);
			full.push({ route: `${providerId}/${model.id}`, name, sent });
		}
		const kind = {
			wire,
			provider: providerId,
			traits: {
				...wireTraits,
				...(wire === "openai" && {
					model: "MODEL",
					wrapsAudio: providerId === "alibaba",
				}),
			},
			droppedParameters: found.droppedParameters,
			reasoning: found.reasoning,
			maxOutput: found.maxOutput,
			inlinesImages: mappings[at].requiresBase64Images === true,
			answers: own.map((body) => {
				if (body.startsWith("! ")) {
					if (!answers.includes(body)) {
						answers.push(body);
					}
					return answers.indexOf(body);
				}
				return createHash("sha256").update(body).digest("hex").slice(0, 8);
			}),
		};
		const { provider: _, ...rest } = kind;
		// The provider matters for Google and Amazon's Responses API alone.
		const key = JSON.stringify(
			wire === "google" || providerId === "aws-mantle" ? kind : rest,
		);
		// Everything about the conversations, and nothing about thinking or prices.
		const way = JSON.stringify([
			wire,
			own.map((body) => {
				if (body.startsWith("! ")) {
					return body;
				}
				const { messages, input, contents, system } = JSON.parse(body);
				return { messages, input, contents, system };
			}),
		]);
		const isNew = folder ? !kinds.has(key) : !ways.has(way);
		ways.add(way);
		if (isNew) {
			kinds.set(key, { label: `${providerId}/${model.id}`, ...kind });
		}
	}
}

if (folder) {
	writeFileSync(`${folder}/contents-full.json`, JSON.stringify(full));
}
const { TESTDATA = new URL("../../testdata", import.meta.url).pathname } =
	process.env;
writeFileSync(
	`${folder ?? TESTDATA}/contents-bodies.json`,
	`${JSON.stringify({
		limit: LIMIT_MB,
		hosted: Object.entries(HOSTED).map(([url, [type, base64]]) => ({
			url,
			// As `processImageUrl` reads it.
			mime:
				{ "": "image/gif", "application/octet-stream": "image/png" }[type] ??
				type.split(";", 1)[0].trim().toLowerCase(),
			base64,
		})),
		requests: requests.map(([name, messages]) => ({
			name,
			messages: JSON.stringify(messages),
		})),
		refusals: answers.map((answer) => answer.slice(2)),
		kinds: [...kinds.values()],
	})}\n`,
);
process.stdout.write(
	`${requests.length} conversations, ${count} mappings of ${kinds.size} kinds, ${answers.length} refusals\n`,
);
// The packages open a Redis client on import, which would keep the process alive.
process.exit(0);
