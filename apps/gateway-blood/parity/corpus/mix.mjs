// mix/*: every feature of a chat together with every other one, in one request of one organization. What each does by itself
// is in the other files. The pairs are made here; by default each of them runs once, with an outcome that changes from pair
// to pair, and `MIX=all` plays every pair with every outcome on every endpoint, `MIX=triples` some threes.
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

import { casesWith, HELLO, SYSTEM } from "../lib/cases.mjs";
import { searching } from "../lib/engines.mjs";
import { fail, failInside, speak } from "../lib/formats.mjs";
import { imported, withRows } from "../lib/listings.mjs";
import { tenantOf } from "../lib/mix-seed.mjs";
import { FOUR, FOUR_PROVIDERS } from "../lib/providers.mjs";
import { orgId, SPONSOR_SECRET, upsert } from "../lib/seed.mjs";
import { WORKTREE } from "../lib/stack.mjs";
import { BLOCKS, setting } from "./safety.mjs";
import { rated } from "./smart.mjs";
import { first, good as drawing } from "./drawings.mjs";
import { GEMINI } from "../lib/loads-seed.mjs";

const { call } = casesWith({ coldOnly: true });
const [FIRST] = FOUR_PROVIDERS;
/** A model with processing tiers whose reasoning comes back encrypted, at two providers. */
const SEALING = "gpt-5.4-mini";
/** One whose calls only the key they came from may go on with. */
const SIGNING = "gemini-3.6-flash";
const CALL_ID = "call_mix1";
const LOOK = speak({
	text: ["Let me look. "],
	tools: [{ id: "s1", name: "web_search", input: { query: "weather" } }],
});
const PIXEL =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const DATA = "gAAAAABparity-encrypted-reasoning==";

/** The moderation service looks at the pictures of a chat. The request id says what it answers. */
const PICTURES = setting({
	imageSafety: { enabled: true, enforce: true, timeoutMs: 1500 },
});
const SCREENING = {
	...PICTURES,
	after: async (redis, database, tenant) => {
		await PICTURES.after(redis, database);
		await database.query(
			"delete from content_filter_flagged_payload where organization_id = $1",
			[orgId(tenant)],
		);
	},
};
/** Keys of accounts with an address nobody has verified. The gateways look at the setting every 20 seconds. */
const HOLDING_BACK = {
	before: async (_, database) => {
		await database.query(
			upsert("system_setting", {
				id: "sign_in_protection",
				enabled: true,
				value: JSON.stringify({ unverifiedKeys: "enforce" }),
			}),
		);
		await sleep(21_000);
	},
	after: async (_, database) => {
		await database.query(
			"delete from system_setting where id = 'sign_in_protection'",
		);
	},
};
const guards = (rule) => ({
	before: async (_, database, tenant) => {
		await database.query(
			upsert("guardrail_rule", {
				id: "parity-rule-mix",
				organization_id: orgId(tenant),
				created_at: "2026-01-02 03:04:05",
				updated_at: "2026-01-02 03:04:05",
				name: "Mixed",
				priority: 100,
				...rule,
				config: JSON.stringify({
					type: "blocked_terms",
					terms: ["foo"],
					matchType: "exact",
					caseSensitive: false,
				}),
			}),
		);
	},
	after: async (_, database) => {
		await database.query("delete from guardrail_violation");
		await database.query(
			"delete from guardrail_rule where id = 'parity-rule-mix'",
		);
	},
});

/**
 * What each feature puts into the request, the database and the answers. `model` is a name to ask for; two features with
 * different ones only meet in a chain. `on` lists the endpoints that can say it, all by default. The columns of its
 * organization are in lib/mix-seed.mjs.
 */
const FEATURES = {
	auto: { model: "auto" },
	smart: { model: "smart" },
	route: { model: "dynamic/by-order" },
	detour: { model: "dynamic/own-priced" },
	custom: { model: "acme/priced" },
	rival: {},
	named: { model: `${FIRST}/${FOUR.id}` },
	tiered: { model: SEALING, body: { service_tier: "flex" } },
	priority: { model: SEALING, body: { service_tier: "priority" } },
	picture: { model: "gemini-2.5-flash-image" },
	// Asked over an image API, of which the client hears nothing.
	drawn: { model: first("openai") },
	prompt: {
		chatOnly: true,
		body: {
			prompt: { id: "greeting", variables: { name: "Ada foo", n: 1.5 } },
		},
	},
	chain: { chatOnly: true, chains: true },
	search: { searches: true },
	filter: { ...setting({ ...BLOCKS, enforceProviderIds: [FIRST, "openai"] }) },
	flagged: {
		say: "classify:harmful",
		...setting({ ...BLOCKS, enforceProviderIds: [FIRST, "openai"] }),
	},
	steered: { say: "Forbidden, they say." },
	guarded: {
		say: "Say foo.",
		...guards({ type: "blocked_terms", action: "redact" }),
	},
	stopped: {
		say: "Say foo.",
		...guards({ type: "blocked_terms", action: "block" }),
	},
	policy: {},
	forgets: {},
	devpass: {},
	chatplan: {},
	guest: { holds: true },
	unpaid: {},
	sponsored: { headers: { "x-onboarding-sponsor": SPONSOR_SECRET } },
	coding: {
		headers: {
			"User-Agent": "codex_cli_rs/0.50.0 (Mac OS 15.0; arm64)",
			"X-Session-Id": "session-1",
		},
		tool: "Edit",
		storage: async (storage, tenant) => {
			const now = Math.floor(Date.now() / 3_600_000) * 3_600_000 - 3_600_000;
			const project = `parity-project-${tenant}`;
			const key = `shared_sessions:s:${project}:${"a".repeat(32)}`;
			await storage.hset(`${key}:meta`, {
				sessionId: "s-a",
				ownerId: `parity-user-${tenant}`,
				agent: "claude-code",
				startedAt: now,
				updatedAt: now,
				title: "Add a cart",
				model: "gpt-4o-mini",
				workspace: "/srv/shop",
			});
			await storage.rpush(
				`${key}:turns`,
				JSON.stringify({ k: "p", t: "Add foo", at: now }),
			);
			await storage.zadd(
				`shared_sessions:idx:p:${project}`,
				now,
				"a".repeat(32),
			);
			await storage.zadd(
				`shared_sessions:idx:m:${project}:parity-user-${tenant}`,
				now,
				"a".repeat(32),
			);
		},
	},
	session: { headers: { "X-Session-Id": "mixed-session" } },
	// A tool that the last message adds, in place where the provider can.
	loads: { loads: true },
	interacts: {
		model: `google-ai-studio/${GEMINI}`,
		headers: { "x-google-interactions": "true" },
	},
	two: { chatOnly: true, body: { n: 2 } },
	cached: { warmUp: 1 },
	bound: {
		chatOnly: true,
		model: SEALING,
		sealed: true,
		before: async (redis, _database, tenant) => {
			const id = createHash("sha256").update(`data:${DATA}`).digest("hex");
			await redis.set(
				`reasoning_credential:${orgId(tenant)}:${id.slice(0, 32)}`,
				JSON.stringify(await pinOf("azure", "LLM_AZURE_API_KEY")),
			);
		},
	},
	signed: {
		chatOnly: true,
		model: `google-ai-studio/${SIGNING}`,
		called: true,
		before: async (redis, _database, tenant) => {
			const id = createHash("sha256").update(CALL_ID).digest("hex");
			await redis.set(
				`reasoning_credential:${orgId(tenant)}:${id.slice(0, 32)}`,
				JSON.stringify(
					await pinOf("google-ai-studio", "LLM_GOOGLE_AI_STUDIO_API_KEY"),
				),
			);
		},
	},
	dear: {
		chatOnly: true,
		body: { max_price: { input: 1e-12, output: 1e-12 } },
	},
	priced: {
		chatOnly: true,
		body: { max_price: { input: 1e-6, output: 1e-5 } },
	},
	direct: { headers: { "x-no-fallback": "true" } },
	denied: {},
	limited: {},
	debugged: { headers: { "x-debug": "true" } },
	thinks: { chatOnly: true, body: { reasoning_effort: "high" } },
	healed: {
		chatOnly: true,
		body: {
			plugins: [{ id: "response-healing" }],
			response_format: { type: "json_object" },
		},
		say: "Say it as JSON.",
	},
	looks: { shows: true },
	packed: { packed: true },
	attributed: {
		headers: {
			"X-Title": "Mixer",
			"HTTP-Referer": "https://mixer.example/app",
			"X-LLMGateway-Team": "red",
			"x-force-trace": "true",
		},
	},
	budgeted: {},
	// A carrier serves the model for less than everybody else.
	listed: withRows([
		imported(FOUR, FOUR_PROVIDERS.at(-1), {
			input_price: "0.00000001",
			output_price: "0.00000002",
		}),
	]),
	screened: {
		shows: true,
		headers: { "x-request-id": "scan-clear-mix" },
		...SCREENING,
	},
	found: {
		shows: true,
		headers: { "x-request-id": "scan-match-mix" },
		...SCREENING,
	},
	unverified: HOLDING_BACK,
	// Each of these is refused by itself, so a pair shows who is heard first.
	barred: {},
	nobody: {},
	overspent: {},
	misnamed: { headers: { "x-source": "not a source!" } },
	toomuch: { body: { max_tokens: 90_000_000 } },
	wordy: { chatOnly: true, body: { verbosity: "low" } },
};

async function pinOf(provider, envVarName) {
	const { getApiKeyFingerprint } = await import(
		pathToFileURL(`${WORKTREE}/packages/shared/dist/api-key-hash.js`).href
	);
	return {
		provider,
		apiKeyHash: getApiKeyFingerprint(`sk-parity-${provider}`),
		source: "env",
		envVarName,
	};
}

const said = speak();
const drawnWell = drawing("openai");
const good = (call) =>
	(call.target.path.includes("/images/") ? drawnWell : said)(call);
/** How the provider takes it, in rounds: with a search the first good answer calls for one. */
const OUTCOMES = {
	whole: { rounds: [good] },
	stream: { stream: true, rounds: [good] },
	"second-try": { rounds: [fail(500), good] },
	"second-try-stream": { stream: true, rounds: [fail(500), good] },
	"all-fail": { rounds: [fail(500)] },
	"all-fail-stream": { stream: true, rounds: [fail(503)] },
	refused: { rounds: [fail(400, "No.")] },
	"key-refused-stream": { stream: true, rounds: [fail(401), good] },
	"fails-inside-stream": { stream: true, rounds: [failInside(500), good] },
	leaves: {
		rounds: [speak({}, { delayMs: 1800 })],
		leave: { hangUpAfter: { ms: 1200 }, settleMs: 2500 },
	},
	"leaves-stream": {
		stream: true,
		rounds: [speak({}, { size: 90, delayMs: 1800 })],
		leave: { hangUpAfter: { ms: 1200 }, settleMs: 2500 },
	},
};

/** Cuts every connection to Redis but our own and the one that listens. */
async function cutRedis({ redis }) {
	const mine = String(await redis.client("ID"));
	for (const line of (await redis.client("LIST")).trim().split("\n")) {
		const { id, flags } = Object.fromEntries(
			line.split(" ").map((field) => field.split(/=(.*)/s, 2)),
		);
		if (id !== mine && !flags.includes("O")) {
			await redis.client("KILL", "ID", id);
		}
	}
}
const cutPostgres = ({ database }) =>
	database.query(
		`select pg_terminate_backend(pid) from pg_stat_activity
		where datname = current_database() and pid <> pg_backend_pid()`,
	);
/** What becomes of Redis or Postgres once the provider has the request. */
const OUTAGES = {
	"redis-full": {
		rounds: [good],
		breaks: ({ redis }) => redis.config("SET", "maxmemory", "1"),
		mends: (redis) => redis.config("SET", "maxmemory", "0"),
	},
	"redis-cut": { rounds: [fail(500), good], breaks: cutRedis },
	"redis-cut-stream": { stream: true, rounds: [good], breaks: cutRedis },
	"postgres-cut-stream": {
		stream: true,
		rounds: [fail(500), good],
		breaks: cutPostgres,
	},
};

const EDIT = {
	name: "Edit",
	description: "Edit a file",
	parameters: { type: "object", properties: {} },
};
const LATER = { ...EDIT, name: "Later", description: "Do it later" };

/** The conversation in the words of an endpoint. */
const SURFACES = {
	chat: {
		path: "/v1/chat/completions",
		body: ({ said, shows, sealed, called, loads, tools, searches }) => ({
			messages: [
				SYSTEM,
				...(sealed
					? [
							HELLO,
							{
								role: "assistant",
								content: "Hello.",
								reasoning_details: [
									{
										type: "reasoning.encrypted",
										data: DATA,
										id: "rs_0a1b",
										format: "openai-responses-v1",
										index: 0,
									},
								],
							},
						]
					: []),
				...(called
					? [
							HELLO,
							{
								role: "assistant",
								content: null,
								tool_calls: [
									{
										id: CALL_ID,
										type: "function",
										function: { name: "Edit", arguments: '{"a":1}' },
									},
								],
							},
							{ role: "tool", tool_call_id: CALL_ID, content: "Done." },
						]
					: []),
				{
					role: "user",
					content: shows
						? [
								{ type: "text", text: said },
								{
									type: "image_url",
									image_url: { url: `data:image/png;base64,${PIXEL}` },
								},
							]
						: said,
					loads_tools: loads ? [LATER.name] : undefined,
				},
			],
			tools: list([
				...[...tools, ...(loads ? [LATER] : [])].map((tool) => ({
					type: "function",
					function: tool,
				})),
				...(searches ? [{ type: "web_search" }] : []),
			]),
		}),
	},
	messages: {
		path: "/v1/messages",
		body: ({ said, shows, tools, searches }) => ({
			max_tokens: 1000,
			system: SYSTEM.content,
			messages: [
				{
					role: "user",
					content: shows
						? [
								{ type: "text", text: said },
								{
									type: "image",
									source: {
										type: "base64",
										media_type: "image/png",
										data: PIXEL,
									},
								},
							]
						: said,
				},
			],
			tools: list([
				...tools.map(({ parameters, ...tool }) => ({
					...tool,
					input_schema: parameters,
				})),
				...(searches
					? [{ type: "web_search_20250305", name: "web_search" }]
					: []),
			]),
		}),
	},
	responses: {
		path: "/v1/responses",
		body: ({ said, shows, loads, tools, searches }) => ({
			instructions: SYSTEM.content,
			input: [
				{
					role: "user",
					content: [
						{ type: "input_text", text: said },
						...(shows
							? [
									{
										type: "input_image",
										image_url: `data:image/png;base64,${PIXEL}`,
									},
								]
							: []),
					],
				},
				...(loads
					? [
							{
								type: "additional_tools",
								role: "developer",
								tools: [{ type: "function", ...LATER }],
							},
						]
					: []),
			],
			tools: list([
				...tools.map((tool) => ({ type: "function", ...tool })),
				...(searches ? [{ type: "web_search" }] : []),
			]),
		}),
	},
};
const list = (items) => (items.length ? items : undefined);
/** A start of both gateways takes longer than many cases, so they only forget now and then which keys have failed. */
let failures = 0;

/** One request with all of `names`, or nothing when no request can have them. */
function mix(names, outcome, surface = "chat") {
	const features = names.map((name) => FEATURES[name]);
	if (surface !== "chat" && features.some(({ chatOnly }) => chatOnly)) {
		return;
	}
	const has = (key) => features.some((feature) => feature[key]);
	const asked = [
		...new Set(features.map(({ model }) => model).filter(Boolean)),
	];
	if (asked.length > 1 && surface !== "chat") {
		return;
	}
	const settings = features.filter(({ before }) => before);
	const { tenant, env } = tenantOf(names);
	const { stream, rounds, leave, breaks, mends } =
		OUTCOMES[outcome] ?? OUTAGES[outcome];
	const model = asked[0] ?? FOUR.id;
	const chains = has("chains") || asked.length > 1;
	const body = {
		...SURFACES[surface].body({
			said:
				features
					.map(({ say }) => say)
					.filter(Boolean)
					.join(" ") || "Say hello in one sentence.",
			shows: has("shows"),
			sealed: has("sealed"),
			called: has("called"),
			loads: has("loads"),
			tools: has("tool") || has("called") ? [EDIT] : [],
			searches: has("searches"),
		}),
		model: chains ? undefined : model,
		...(chains && {
			models: asked.length > 1 ? asked : [model, `openai/${SEALING}`],
		}),
		stream,
		...Object.assign({}, ...features.map((feature) => feature.body)),
	};
	const text = JSON.stringify(body);
	const headers = Object.assign(
		{},
		...features.map((feature) => feature.headers),
	);
	const answers = has("searches")
		? rounds.flatMap((round) => (round === good ? [LOOK, good] : [round]))
		: rounds;
	const judge = rated(1);
	let stores;
	call(
		`mix/${names.join("+")}/${surface === "chat" ? "" : `${surface}-`}${outcome}`,
		{
			path: SURFACES[surface].path,
			tenant,
			env,
			body: has("packed") ? gzipSync(text) : text,
			headers: {
				...headers,
				...(has("packed") && { "Content-Encoding": "gzip" }),
			},
			upstream: byClassifier(judge, answers, () => stores && breaks?.(stores)),
			poisons: rounds[0] !== good && failures++ % 8 === 7,
			...(has("warmUp") && { warmUp: 1 }),
			before: async (redis, database, _port, storage) => {
				stores = { redis, database };
				for (const { before } of settings) {
					await before(redis, database, tenant);
				}
				for (const feature of features) {
					await feature.storage?.(storage, tenant);
				}
			},
			after: async (redis, database) => {
				await mends?.(redis);
				// The run that fills a cache has nothing done to it before.
				stores = undefined;
				for (const { after } of settings) {
					await after?.(redis, database, tenant);
				}
			},
			leavesHeld: has("holds"),
			...leave,
		},
	);
}

/**
 * The classifier of `smart` has a host of its own; the one of the content filter is asked by another name. Whoever is asked
 * first, each gateway hears the same answers from the first on.
 */
function byClassifier(judge, answers, breaks) {
	let other;
	let isBroken;
	return async (call) => {
		if (call.record.nth === 0) {
			other = searching(answers);
			isBroken = false;
		}
		if (
			call.target.host.includes("typesafe") &&
			!JSON.stringify(call.json).includes("classify:")
		) {
			return await judge(call);
		}
		if (!isBroken && !isJudge(call)) {
			isBroken = true;
			await breaks();
		}
		return await other(call);
	};
}

const hash = (text) =>
	createHash("sha256").update(text).digest().readUInt32BE(0);
const outcomes = Object.keys(OUTCOMES);
const names = Object.keys(FEATURES);
const outages = Object.keys(OUTAGES);
const wanted = process.env.MIX ?? "";
const limit = Number(
	process.env.MIX_COUNT ?? (wanted === "triples" ? 400 : Infinity),
);
const seed = process.env.MIX_SEED ?? "";
const plays = wanted === "triples" ? threes() : pairs();
/** `MIX_COUNT` takes some of them, others with another `MIX_SEED`. */
const kept = new Set(
	plays
		.toSorted((a, b) => hash(seed + a.join()) - hash(seed + b.join()))
		.slice(0, limit),
);
for (const play of plays) {
	if (kept.has(play)) {
		mix(...play);
	}
}
/** Threes that found something once. */
if (!wanted) {
	for (const outcome of ["whole", "stream"]) {
		mix(["prompt", "search", "devpass"], outcome);
		mix(["prompt", "search", "coding"], outcome);
	}
}

function pairs() {
	const list = [];
	for (const [index, one] of names.entries()) {
		for (const other of names.slice(index + 1)) {
			const pair = [one, other];
			const turn = hash(pair.join());
			if (wanted === "all") {
				for (const surface of Object.keys(SURFACES)) {
					for (const outcome of [...outcomes, ...outages]) {
						list.push([pair, outcome, surface]);
					}
				}
				continue;
			}
			list.push([pair, outcomes[turn % outcomes.length], "chat"]);
			if (turn % 8 === 0) {
				list.push([pair, outages[(turn >>> 4) % outages.length], "chat"]);
			}
			if (turn % 6 < 2) {
				for (const surface of ["messages", "responses"]) {
					list.push([pair, outcomes[(turn >>> 8) % outcomes.length], surface]);
				}
			}
		}
	}
	return list;
}

function threes() {
	const list = [];
	const seen = new Set();
	for (let i = 0; seen.size < limit; i++) {
		const three = [0, 1, 2]
			.map((n) => hash(`${i}-${n}-${seed}`) % names.length)
			.toSorted((a, b) => a - b);
		const key = three.map((at) => names[at]).join("+");
		if (new Set(three).size === 3 && !seen.has(key)) {
			seen.add(key);
			const turn = hash(key);
			list.push([
				three.map((at) => names[at]),
				outcomes[turn % outcomes.length],
				turn % 5 < 3 ? "chat" : ["messages", "responses"][turn % 2],
			]);
		}
	}
	return list;
}
/** Whoever judges is asked beside the reads of the database, and what those then find would be chance. */
function isJudge({ req }) {
	return /\/(classify|moderations|scan|match|systemone)$/.test(req.url);
}
