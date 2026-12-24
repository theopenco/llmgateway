// The whole TypeScript gateway inside this process, with rows, provider answers, random numbers and the
// clock in the hands of the caller. Tables nobody sets come from the seeded Postgres, Redis is real.

let isPatched = false;

import { generateKeyPairSync } from "node:crypto";
import { createRequire, registerHooks } from "node:module";

const root = new URL("../../../../", import.meta.url);
export const load = async (path) => await import(new URL(path, root).href);

process.env.NODE_ENV = "production";
process.env.LOG_LEVEL = "fatal";
process.env.EXPLORATION_RATE ??= "0";
process.env.GATEWAY_RATE_LIMITS_ENABLED = "false";

/** Every provider gets a made-up key, except those in `without`. */
export const without = ["groq", "together-ai"];
const { providers, hasRegionSpecificEnvKey, hasProviderEnvironmentToken } =
	await load("packages/models/dist/index.js");
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
export const account = JSON.stringify({
	type: "service_account",
	project_id: "routing",
	client_email: "routing@routing.iam.gserviceaccount.com",
	private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
	token_uri: "https://oauth2.googleapis.com/token",
});
for (const { id, env } of providers) {
	for (const name of Object.values(env.required)) {
		delete process.env[name];
		if (!without.includes(id)) {
			process.env[name] = name.includes("SERVICE_ACCOUNT")
				? account
				: name.includes("BASE_URL")
					? "https://routing.test"
					: `sk-routing-${id}`;
		}
	}
	for (const name of Object.values(env.optional ?? {})) {
		delete process.env[name];
	}
}
process.env.LLM_AZURE_RESOURCE = "routing";
process.env.LLM_AZURE_ANTHROPIC_RESOURCE = "routing";
/** One provider has a key for a second region. */
process.env.LLM_ALIBABA_API_KEY__CN_BEIJING = "sk-routing-alibaba-beijing";

// The draws of the exploration come from the case, so that Blood can repeat them.
let state = 0n;
const MASK = (1n << 64n) - 1n;
let drawn = 0;
globalThis.__routingDraw = () => {
	drawn++;
	state = (state + 0x9e3779b97f4a7c15n) & MASK;
	let z = state;
	z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK;
	z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK;
	z ^= z >> 31n;
	return Number(z >> 11n) / 2 ** 53;
};
export const seedDraws = (seed) => {
	state = BigInt(seed);
	drawn = 0;
};
/** How many numbers were drawn since. */
export const countDraws = () => drawn;
registerHooks({
	load(url, context, next) {
		const loaded = next(url, context);
		if (!url.endsWith("/get-cheapest-from-available-providers.js")) {
			return loaded;
		}
		const source = String(loaded.source);
		const patched = source
			.replace("randomFloat() <", "globalThis.__routingDraw() <")
			.replace(
				"randomInt(0, stableProviders.length)",
				"Math.floor(globalThis.__routingDraw() * stableProviders.length)",
			);
		if (patched.split("__routingDraw").length !== 3) {
			throw new Error("the exploration draws were not found");
		}
		isPatched = true;
		return { ...loaded, source: patched };
	},
});

/** Rows by table: a list of objects, or a function of the parameters that gives one. */
export const tables = {};
/** Changes to rows that come from Postgres, by table. */
export const patches = {};
const pg = createRequire(new URL("packages/db/package.json", root))("pg");
const query = pg.Client.prototype.query;
const columnsOf = (text) =>
	text
		.slice("select ".length, text.search(/ from /i))
		.split(/, (?=")/)
		.map((column) => column.match(/"([^"]+)"$/)?.[1]);
pg.Client.prototype.query = function (config, values, callback) {
	const text = typeof config === "string" ? config : config?.text;
	const done = [values, callback].find((item) => typeof item === "function");
	const params = Array.isArray(values) ? values : (config?.values ?? []);
	const table = text?.match(/ from "(\w+)"/)?.[1];
	const isJoin = table === "user_organization" && text.includes("iam_rule");
	const name = isJoin ? "organization_team_iam_rule" : table;
	if (!name || !text.startsWith("select ") || !(name in tables)) {
		const patch = patches[name];
		if (!patch) {
			return query.call(this, config, values, callback);
		}
		const columns = columnsOf(text);
		const patched = (result) => {
			for (const row of result?.rows ?? []) {
				for (const [column, value] of Object.entries(patch)) {
					if (columns.includes(column)) {
						row[Array.isArray(row) ? columns.indexOf(column) : column] = value;
					}
				}
			}
			return result;
		};
		return done
			? query.call(this, config, params, (error, result) =>
					done(error, patched(result)),
				)
			: query.call(this, config, values).then(patched);
	}
	const columns = columnsOf(text);
	const found =
		typeof tables[name] === "function"
			? tables[name](params, text)
			: tables[name];
	const rows = found.map((row) =>
		Array.isArray(row) ? row : columns.map((column) => row[column] ?? null),
	);
	const result = { rows, rowCount: rows.length, fields: [], command: "SELECT" };
	if (done) {
		process.nextTick(done, null, result);
		return undefined;
	}
	return Promise.resolve(result);
};

/** What the providers got, and the status they answer with, by provider id. */
export const sent = [];
export const failing = new Map();
const json = (body, status = 200) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
const ANSWERS = [
	[
		/\/moderations$/,
		{
			id: "m",
			model: "m",
			results: [{ flagged: false, categories: {}, category_scores: {} }],
		},
	],
	[
		/\/messages$|rawPredict$/i,
		{
			id: "a",
			type: "message",
			role: "assistant",
			model: "m",
			content: [{ type: "text", text: "Hi" }],
			stop_reason: "end_turn",
			usage: { input_tokens: 5, output_tokens: 1 },
		},
	],
	[
		/generateContent$/i,
		{
			candidates: [
				{
					content: { role: "model", parts: [{ text: "Hi" }] },
					finishReason: "STOP",
				},
			],
			usageMetadata: {
				promptTokenCount: 5,
				candidatesTokenCount: 1,
				totalTokenCount: 6,
			},
		},
	],
	[
		/\/responses$/,
		{
			id: "r",
			object: "response",
			status: "completed",
			output: [
				{
					type: "message",
					role: "assistant",
					content: [{ type: "output_text", text: "Hi" }],
				},
			],
			usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 },
		},
	],
	[
		/\/converse$/,
		{
			output: { message: { role: "assistant", content: [{ text: "Hi" }] } },
			stopReason: "end_turn",
			usage: { inputTokens: 5, outputTokens: 1, totalTokens: 6 },
		},
	],
	[
		/./,
		{
			id: "c",
			object: "chat.completion",
			created: 1,
			model: "m",
			choices: [
				{
					index: 0,
					message: { role: "assistant", content: "Hi" },
					finish_reason: "stop",
				},
			],
			usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
		},
	],
];
let statusOfNext = () => 200;
export const answerWith = (status) => {
	statusOfNext = status;
};
globalThis.fetch = async (input, init) => {
	const url = String(input?.url ?? input);
	if (url.startsWith("https://oauth2.googleapis.com")) {
		return json({ access_token: "token", expires_in: 3600 });
	}
	const { pathname } = new URL(url);
	sent.push({ url, body: JSON.parse(init?.body ?? "null") });
	const status = statusOfNext(sent.length, url);
	if (status !== 200) {
		return json({ error: { message: `scripted ${status}` } }, status);
	}
	return json(ANSWERS.find(([end]) => end.test(pathname))[1]);
};

// A clock that can be moved.
const RealDate = Date;
let offset = 0;
export const moveClock = (at) => {
	offset = at === undefined ? 0 : at - RealDate.now();
};
globalThis.Date = class extends RealDate {
	constructor(...args) {
		super(...(args.length > 0 ? args : [RealDate.now() + offset]));
	}
	static now() {
		return RealDate.now() + offset;
	}
};

const cache = await load("packages/cache/dist/index.js");
export const redis = cache.redisClient;
const { app } = await load("apps/gateway/dist/app.js");
if (!isPatched) {
	throw new Error("the ranking was imported before gateway.mjs");
}

const inspect = async (body, headers) => {
	const response = await app.request("http://gateway/v1/chat/completions", {
		method: "POST",
		headers: { "content-type": "application/json", ...headers },
		body: JSON.stringify(body),
	});
	return {
		status: response.status,
		headers: response.headers,
		text: await response.text(),
	};
};

/** Sends one request and returns the answer with the rows that were logged for it. */
export async function ask(body, headers) {
	sent.length = 0;
	const answer = await inspect(body, headers);
	const rows = [];
	for (let i = 0; i < 12; i++) {
		const line = await cache.storageRedisClient.rpop(cache.LOG_QUEUE);
		if (line) {
			const queued = JSON.parse(line);
			rows.push(...(Array.isArray(queued) ? queued : [queued]));
			i = Math.max(i, 10);
		} else {
			await new Promise((resolve) => setTimeout(resolve, 3));
		}
	}
	return { ...answer, rows };
}

/** What the platform's own keys reach: provider ids, and [provider, region] pairs. */
export const platform = {
	providers: providers
		.map(({ id }) => id)
		.filter((id) => id !== "llmgateway" && hasProviderEnvironmentToken(id)),
	regions: providers.flatMap(({ id, regionConfig }) =>
		(regionConfig?.regions ?? [])
			.filter(
				(region) =>
					region.id === regionConfig.defaultRegion ||
					hasRegionSpecificEnvKey(id, region.id),
			)
			.map((region) => [id, region.id]),
	),
	regional: providers.filter((entry) => entry.regionConfig).map(({ id }) => id),
};
