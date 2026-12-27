// Records how the compiled TypeScript picks a model for `smart` and where dynamic routes lead: routes-smart.json and
// routes-graphs.json. The classifier, its credential and Redis are played by stubs, so nothing has to run.
import { writeFileSync } from "node:fs";
import { registerHooks } from "node:module";

const { WT, TESTDATA } = process.env;
const scale = Number(process.env.GOLDEN_SCALE ?? 1);
let state = Number(process.env.GOLDEN_SEED ?? 5);
/** mulberry32, for scenes in which every part is independent of the others. */
const random = (n) => {
	state = (state + 0x6d2b79f5) | 0;
	let t = Math.imul(state ^ (state >>> 15), 1 | state);
	t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
	return ((t ^ (t >>> 14)) >>> 0) % n;
};
const pick = (list) => list[random(list.length)];
const some = (list, most) =>
	Array.from({ length: random(most + 1) }, () => pick(list));
process.env.LOG_LEVEL = "fatal";

const stub = {};
globalThis.smartStub = stub;
registerHooks({
	load(url, context, next) {
		if (url.endsWith("/chat/tools/content-filter-credential.js")) {
			return {
				format: "module",
				shortCircuit: true,
				source: `
					export const hasContentFilterCredential = async () => globalThis.smartStub.credential;
					export const resolveContentFilterCredential = async (provider, path) => ({ id: "k", providerToken: "t", url: "https://c.example" + path });
					export const reportContentFilterCredentialResult = () => {};
					export const countInternalCall = () => {};
				`,
			};
		}
		const loaded = next(url, context);
		return url.endsWith("/chat/tools/log-classifier-usage.js")
			? {
					...loaded,
					source: String(loaded.source).replace(
						/void trackPendingWork\([\s\S]*?\}\)\);/,
						"globalThis.smartStub.row = { prompt: params.prompt, usage, answers: JSON.stringify(params.answers ?? null).slice(0, 1000), size: params.responseSize, costs };",
					),
				}
			: loaded;
	},
});

const gateway = async (path) =>
	await import(`${WT}/apps/gateway/dist/chat/tools/${path}.js`);
const { providers } = await import(`${WT}/packages/models/dist/index.js`);
const { selectSmartRoutingModel, describeSmartRoutingSwitch } = await gateway(
	"smart-routing-selection",
);
const { evaluateDynamicRoute } = await gateway("evaluate-dynamic-route");
const { graphUsesClassifier, parseCustomDynamicRouteModelRef } = await import(
	`${WT}/packages/shared/dist/dynamic-route.js`
);
const { smart, describeCache } = await import("../../scripts/export/smart.mjs");
const { logger } = await import(`${WT}/packages/logger/dist/index.js`);
for (const level of ["debug", "error"]) {
	logger[level] = () => {};
}

const NOW = 1_766_000_000_000;
const PROVIDERS = ["anthropic", "openai", "groq"];
// No provider promises this today.
providers.find(
	({ id }) => id === "openai",
).reasoningEffortChangePreservesCache = true;

const maybe = (value, one = 3) => (random(one) === 0 ? undefined : value);
const chance = (one) => random(one) === 0;
const share = () => random(1001) / 1000;

const WORDS = [
	"fix",
	"the bug",
	"é",
	"\ud83d\ude00",
	"\n",
	"  ",
	"plan",
	"\u2028",
];
const text = (most = 6) => some(WORDS, most).join(" ");
const long = () =>
	Array.from({ length: 900 + random(2500) }, () => pick(WORDS)).join(
		pick(["", " "]),
	);
const anyText = () =>
	pick([text, text, text, text, () => "", () => "\ud83d", long])();
const part = () =>
	pick([
		() => ({ type: "text", text: anyText() }),
		() => ({ type: "text", text: text() }),
		() => ({ type: "image_url", image_url: { url: "https://a.example/b" } }),
	])();
const content = () =>
	pick([
		anyText,
		anyText,
		anyText,
		() => null,
		() => some([0, 0, 0], 3).map(part),
	])();
const message = (role) => ({
	role,
	content: content(),
	...(role === "assistant" &&
		chance(4) && {
			tool_calls: chance(4)
				? []
				: [
						{
							id: "c",
							type: "function",
							function: { name: "f", arguments: "{}" },
						},
					],
		}),
});
const messages = () => [
	...some(["system", "system"], 2).map(message),
	...some(["user", "assistant", "tool", "user", "system", "developer"], 7).map(
		message,
	),
	...(chance(8) ? [] : [message(chance(8) ? "assistant" : "user")]),
	...(chance(2) ? [{ role: "user", content: "go on" }] : []),
	...(chance(8) ? [message(pick(["system", "developer"]))] : []),
];

const LEVELS = ["low", "medium", "high"];
const TASKS = ["coding", "agentic", "nonsense", 5];
const OUTPUTS = ["code", "long_form", "poem"];
const CHANGES = ["same", "easier", "harder", "different", "unclear", "odd"];

const price = (scale) => `${((1 + random(900)) * scale) / 100}e-6`;
const deployment = (scale) => ({
	providerId: pick(PROVIDERS),
	inputPrice: maybe(price(scale), 12),
	outputPrice: maybe(price(5 * scale), 12),
	cachedInputPrice: maybe(price(scale), 2),
	cacheWriteInputPrice: maybe(price(scale), 2),
});
const candidates = () =>
	Array.from({ length: 1 + random(6) }, (_, i) => ({
		modelId: `m${i}`,
		modelDef: {
			name: maybe(`Model ${i}`, 6),
			description: maybe(`good at ${text(2)}`),
		},
		price: (chance(4) ? random(4) : i) / 1e6,
		providers: Array.from({ length: 1 + random(3) }, () =>
			deployment(1 + 2 * i),
		),
	}));

const classification = (ids) => ({
	difficulty: pick(LEVELS),
	difficultyScore: maybe(share() * 2),
	difficultyProbabilities: maybe({ low: share(), high: share() }),
	task: maybe(pick(["coding", "math"])),
	outputType: maybe("code"),
	bestModel: maybe(pick([...ids, "gone"])),
	bestModelConfidence: maybe(share()),
	bestModelProbabilities: maybe({ [pick(ids)]: share() }),
	effort: maybe(pick(LEVELS)),
	latencyMs: maybe(random(900)),
});
const entry = (ids) => ({
	version: maybe(1 + random(9), 5),
	classification: classification(ids),
	selectedModel: pick([...ids, ...ids, "gone"]),
	effort: maybe(pick(LEVELS)),
	turnCount: maybe(1 + random(14), 6),
	turnsSinceCheck: maybe(random(5), 6),
	turnsSinceSwitch: maybe(random(6), 6),
	lastCheckAt: maybe(NOW - random(1e6)),
	other: maybe({ kept: true }, 2),
});
const activity = () => ({
	lastActivityAt: NOW - pick([1000, 200_000, 301_000, 300_000, 3_700_000]),
	lastFinishReason: pick([
		"completed",
		"completed",
		"completed",
		"length_limit",
		"tool_calls",
		"",
	]),
	lastProvider: pick([...PROVIDERS, "gone"]),
	lastPromptTokens: random(90_000),
	usedExtendedCache: chance(3),
	requests: chance(10) ? 0 : 1 + random(20),
	promptTokens: chance(10) ? 0 : random(3_000_000),
	cachedTokens: random(3_000_000),
	outputTokens: random(60_000),
});
const probabilities = (keys) =>
	pick([
		() => undefined,
		() => null,
		() => [share(), share(), "x"],
		() => Object.fromEntries(some(keys, 8).map((key) => [key, share()])),
		() =>
			Object.fromEntries(
				some(keys, 8).map((key) => [key, pick([1, "1", null, 0.5])]),
			),
	])();
const answer = (ids) => ({
	model: "jev",
	answers: pick([
		undefined,
		null,
		"text",
		...Array.from({ length: 12 }, () => ({
			difficulty: pick([
				undefined,
				{ score: "1" },
				...Array.from({ length: 12 }, () => ({
					type: "score",
					score: pick([0, 0.5, 1.49, 1.5, 2, 7, -3, share() * 2]),
					probabilities: probabilities(["0", "1", "2", "3"]),
				})),
			]),
			task: maybe({ choice: pick(TASKS) }),
			output_type: maybe({ choice: pick(OUTPUTS) }),
			best_model: maybe(
				{
					choice: pick([...ids, "gone", null]),
					confidence: pick([share(), share(), share(), undefined, null, "0.9"]),
					probabilities: probabilities([...ids, "gone"]),
				},
				6,
			),
			effort: maybe({ choice: pick([...LEVELS, "extreme"]) }, 6),
			work_change: maybe(
				{
					choice: pick(CHANGES),
					confidence: pick([0.9, 0.9, 0.6, 0.59, undefined, "0.7", null]),
				},
				8,
			),
		})),
	]),
	usage: pick([
		undefined,
		null,
		{ input_tokens: random(4000) },
		{ input_tokens: 812, output_tokens: 7 },
		{ input_tokens: "4" },
	]),
});
const response = (ids) =>
	pick([
		() => ({ status: 500, body: "no" }),
		() => ({ status: 200, body: "no json" }),
		() => ({ status: 200, body: "" }),
		() => ({ error: true }),
		...Array.from({ length: 20 }, () => () => ({
			status: 200,
			body: JSON.stringify(answer(ids)),
		})),
	])();

const context = {
	requestId: "r",
	project: { id: "p", organizationId: "o" },
	apiKey: { id: "a" },
	retentionLevel: "retain",
	requestedModel: "smart",
};
const realNow = Date.now;

// What every body repeats. The test leaves the same out of its own.
const inner = (object) => JSON.stringify(object).slice(1, -1);
const REPEATED = [
	inner(smart.questions.always),
	inner(smart.questions.effort),
	inner(smart.questions.workChange.criteria),
];
const abridged = (body) =>
	REPEATED.reduce((text, part) => text.replace(part, "@"), body);

async function selection() {
	const list = candidates();
	const ids = list.map(({ modelId }) => modelId);
	const session = !chance(5);
	const scene = {
		candidates: list,
		config: {
			classifier: chance(10) ? "none" : "jev",
			models: [...ids, "never"],
			fallbackModel: maybe(pick([...ids, "never"]), 2),
		},
		allowed: !chance(12),
		billable: !chance(12),
		credential: !chance(12),
		callerEffort: chance(4),
		session,
		saved:
			session && !chance(4) ? JSON.parse(JSON.stringify(entry(ids))) : null,
		activity: chance(8) ? null : activity(),
		messages: messages(),
		tools: some(["read", "write"], 2),
		hasImages: chance(4),
		estimatedInputTokens: random(9000),
		response: response(ids),
		// Another request of the session may have been faster.
		stored: chance(5) ? { ...entry(ids), version: 90 } : undefined,
	};
	const calls = [];
	Object.assign(stub, { credential: scene.credential, row: undefined });
	globalThis.fetch = async (url, { body }) => {
		calls.push(["fetch", abridged(body)]);
		if (scene.response.error) {
			throw new TypeError("fetch failed");
		}
		return new Response(scene.response.body, { status: scene.response.status });
	};
	const store = {
		get: async () => scene.saved,
		getActivity: async () => scene.activity,
		claim: async (value) => {
			calls.push(["claim", JSON.stringify(value)]);
			return scene.stored ?? value;
		},
		replace: async (version, value) => {
			const written = { ...value, version: version + 1 };
			calls.push(["replace", version, JSON.stringify(written)]);
			return scene.stored ?? written;
		},
		touch: async () => {
			calls.push(["touch"]);
		},
	};
	Date.now = () => NOW;
	const result = await selectSmartRoutingModel({
		candidates: list,
		configuredModels: scene.config.models,
		classifier: scene.config.classifier,
		fallbackModel: scene.config.fallbackModel,
		classifierAllowed: scene.allowed,
		classifierBillable: scene.billable,
		callerEffort: scene.callerEffort,
		sessionStore: session ? store : undefined,
		messages: scene.messages,
		toolNames: scene.tools,
		hasImages: scene.hasImages,
		estimatedInputTokens: scene.estimatedInputTokens,
		context,
	});
	Date.now = realNow;
	const { decision } = result;
	return {
		...scene,
		messages: JSON.stringify(scene.messages),
		saved: scene.saved && JSON.stringify(scene.saved),
		stored: scene.stored && JSON.stringify(scene.stored),
		config: JSON.stringify(scene.config),
		want: {
			calls,
			row: stub.row,
			candidate: result.candidate.modelId,
			effort: result.effort,
			hard: result.classification?.difficulty === "high",
			decision: JSON.stringify(decision),
			change: decision.switch && describeSmartRoutingSwitch(decision.switch),
		},
	};
}

/** Keeps a scene as long as something in it is new. */
const seen = new Map();
function isNew({ want, callerEffort }) {
	const decision = JSON.parse(want.decision);
	const features = [
		`trigger ${decision.trigger} ${decision.keptReason} ${decision.switch?.reason} ${decision.switch?.direction}`,
		`skip ${decision.classifierSkipped} ${decision.classifierFailed} ${decision.usedFallback} ${decision.classifierReused}`,
		`calls ${want.calls.map(([name]) => name)}`,
		`effort ${decision.effortSource} ${want.effort} ${callerEffort}`,
		`probabilities ${typeof decision.difficultyProbabilities} ${Object.keys(decision.bestModelProbabilities ?? {}).length}`,
		`confidence ${typeof decision.bestModelConfidence} ${decision.band}`,
		`work ${decision.workChange} ${decision.trigger}`,
		`row ${want.row && JSON.stringify(want.row.usage).replaceAll(/\d+/g, "n")}`,
	];
	const fresh = features.filter((feature) => (seen.get(feature) ?? 0) < 2);
	for (const feature of fresh) {
		seen.set(feature, (seen.get(feature) ?? 0) + 1);
	}
	return fresh.length > 0;
}

const selections = [];
for (let i = 0; i < 12_000 * scale; i++) {
	const scene = await selection();
	if (scale > 1 ? i % 12 === 0 : isNew(scene)) {
		selections.push(scene);
	}
}
// The long texts are what makes them large.
const size = (scene) => JSON.stringify(scene).length;
const [small, large] = [true, false].map((wanted) =>
	selections.filter((scene) => size(scene) < 9000 === wanted),
);

writeFileSync(
	`${TESTDATA}/routes-smart.json`,
	`${JSON.stringify({
		now: NOW,
		smart,
		caches: Object.fromEntries(
			PROVIDERS.map((id) => [
				id,
				describeCache(providers.find((provider) => provider.id === id)),
			]),
		),
		selections: scale > 1 ? selections : [...small, ...large.slice(0, 6)],
	})}\n`,
);

// Dynamic routes

const IDS = ["a", "b", "c", "d", "e"];
// The node that is made; most of them lead on to later ones.
let here = "";
const next = () =>
	pick([
		...IDS.filter((id) => id > here),
		chance(6) ? pick(IDS) : "e",
		chance(12) ? "nowhere" : "e",
	]);
const BODY_PATHS = [
	"n",
	"s",
	"deep.one",
	"list.0",
	"list.length",
	"list",
	"gone",
	"nil",
	"t",
	"list.x",
	"deep.one.two",
	"constructor",
];
const field = () =>
	pick([
		() => ({ source: "header", path: pick(["X-Tier", "x-gone"]) }),
		() => ({ source: "body", path: pick(BODY_PATHS) }),
		() => ({ source: "body", path: pick(BODY_PATHS) }),
		() => ({
			source: "metadata",
			path: pick(["orgId", "projectId", "apiKeyId", "plan"]),
		}),
	])();
const VALUES = [
	"gold",
	"5",
	5,
	1e21,
	"true",
	true,
	"o",
	0.1,
	"",
	"one",
	2,
	"ol",
	"3",
];
const condition = () => {
	const op = pick(["eq", "neq", "in", "contains", "gt", "lt", "exists"]);
	return {
		field: field(),
		op,
		value:
			op === "in"
				? some(VALUES, 4)
				: op === "gt" || op === "lt"
					? pick([0, 5, 4.5, -1])
					: op === "exists"
						? undefined
						: pick(VALUES),
		next: next(),
	};
};
const node = (id) => ({
	id,
	...pick([
		() => ({
			type: "model",
			model: pick(["gpt-5", "own/thing"]),
			providers: maybe(some(PROVIDERS, 2), 2),
		}),
		() => ({ type: "end" }),
		() => ({
			type: "conditional",
			conditions: some([0, 0, 0], 3).map(condition),
			else: next(),
		}),
		() => ({
			type: "conditional",
			conditions: some([0, 0, 0], 3).map(condition),
			else: next(),
		}),
		() => ({
			type: "classifier",
			classifier: "jev",
			on: pick(["difficulty", "task", "outputType"]),
			cases: some(["low", "high", "coding", "code"], 3).map((value) => ({
				value,
				next: next(),
			})),
			else: next(),
		}),
		() => ({
			type: "percentage",
			splits: Array.from({ length: 1 + random(3) }, () => ({
				weight: pick([10, 33.3, 0, 50, 1]),
				next: next(),
			})),
		}),
	])(),
});
const facts = () => ({
	headers: { "x-tier": maybe(pick(["gold", "5", "", "o"])) },
	body: {
		n: pick([5, 0, 4.6, 1e21, "5", " 7 ", "x", true, null]),
		s: pick(["gold", "", "\ud83d\ude00one"]),
		deep: pick([
			{ one: "gold" },
			{ one: 5 },
			null,
			"text",
			{ one: { two: 3 } },
		]),
		list: some(["gold", 2, { a: 1 }], 3),
		nil: null,
		t: pick([true, false]),
	},
	metadata: { orgId: "o", projectId: "p", apiKeyId: "k", plan: "enterprise" },
	splitKey: pick(["session-1", "s\u00e9\ud83d\ude00", "r"]) + random(1000),
	classification: pick([
		null,
		{ difficulty: "high", task: "coding" },
		{ difficulty: "low", outputType: "code" },
	]),
});

const graphs = Array.from({ length: 260 * scale }, () => {
	const nodes = IDS.map((id) => {
		here = id;
		return node(id);
	});
	const graph = { entry: chance(3) ? pick(IDS) : "a", nodes };
	const { headers, ...rest } = facts();
	const context = { ...rest, getHeader: (name) => headers[name.toLowerCase()] };
	let want;
	try {
		want = evaluateDynamicRoute(graph, context);
	} catch (error) {
		want = { broken: error.message };
	}
	return {
		graph,
		headers,
		...rest,
		classifies: graphUsesClassifier(graph),
		want,
	};
});

const REFERENCES = [
	"gpt-5",
	"own/thing",
	"own/a/b",
	"/x",
	"own/",
	"dynamic/x",
	"openai/gpt-5",
	"Own/x",
	"a-b/c",
	"a--b/c",
	"-a/b",
	"a-/b",
	"a1/b",
	"",
];
writeFileSync(
	`${TESTDATA}/routes-graphs.json`,
	`${JSON.stringify({
		mostHops: smart.mostHops,
		reserved: smart.reservedNames,
		providers: ["openai"],
		references: REFERENCES.map((model) => [
			model,
			parseCustomDynamicRouteModelRef(model) ?? null,
		]),
		graphs,
	})}\n`,
);
process.exit(0);
