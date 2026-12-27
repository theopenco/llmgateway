// What the content filter of the compiled TypeScript decides: its plans, what classifiers read, what their answers mean.
// Needs neither database nor Redis: what the filter reads there is handed in, and `fetch` answers from a script.
import { writeFileSync } from "node:fs";
import { registerHooks } from "node:module";

const { WT, GOLDEN_OUT } = process.env;
if (!GOLDEN_OUT) {
	throw new Error("run through generate.sh");
}

const stubs = {
	"lib/org-rate-limit.js":
		"export const getOrganizationLifetimeSpend = async () => globalThis.golden.spend; export const loadOrganizationLifetimeSpend = getOrganizationLifetimeSpend;",
	"tools/content-filter-credential.js":
		"const none = () => {}; export const hasContentFilterCredential = async () => true; export { none as markContentFilterCredentialRateLimited, none as reportContentFilterCredentialResult, none as resolveContentFilterCredential };",
	"lib/moderation-key-spread.js":
		"const none = () => {}; export { none as getRateLimitedModerationKeyIds, none as isModerationKeySpreadEnabled, none as markModerationKeyRateLimited };",
	"tools/moderation-cache.js":
		"const none = () => {}; export { none as moderationCacheKey, none as readModerationCache, none as writeModerationCache };",
	"tools/content-filter-skips.js":
		"export const reportSkippedContentCheck = () => {};",
};
registerHooks({
	resolve(specifier, context, next) {
		const name = Object.keys(stubs).find((path) =>
			specifier.endsWith(`/${path.split("/")[1]}`),
		);
		return name && specifier.startsWith(".")
			? {
					url: `data:text/javascript,${encodeURIComponent(stubs[name])}`,
					shortCircuit: true,
				}
			: next(specifier, context);
	},
});

// TypeScript makes its defaults once, when it starts.
process.env.HOSTED = "true";
process.env.LLM_CONTENT_FILTER_INTERNAL_URL = " http://classifier.test// ";
const NOW = Date.UTC(2026, 11, 25);
globalThis.Date = class extends Date {
	constructor(...parts) {
		super(...(parts.length > 0 ? parts : [NOW]));
	}

	static now() {
		return NOW;
	}
};
performance.now = () => 0;

const tools = `${WT}/apps/gateway/dist/chat/tools`;
const tiered = await import(`${tools}/tiered-content-filter.js`);
const openai = await import(`${tools}/openai-content-filter.js`);
const internal = await import(`${tools}/internal-content-filter.js`);
const classifiers = await import(`${tools}/content-filter-classifier.js`);
const standIns = await import(`${tools}/content-filter-fallback.js`);
const lowTrust = await import(`${tools}/low-trust-sexual-images.js`);
const { parseContentFilterSettings, parseEuContentFilterSettings } =
	await import(`${WT}/packages/shared/dist/index.js`);

let seed = 7;
const random = () => {
	seed = (seed * 48271) % 2147483647;
	return seed / 2147483647;
};
const pick = (list) => list[Math.floor(random() * list.length)];
const some = (list, chance = 0.5) => list.filter(() => random() < chance);
const maybe = (chance, value) => (random() < chance ? value() : undefined);
const save = (name, value) =>
	writeFileSync(
		`${GOLDEN_OUT}/safety-${name}.json`,
		`${JSON.stringify(value)}\n`,
	);

// Plans

const NAMES = ["openai", "jev", "internal"];
const GROUPS = ["csam", "sexual", "cyber"];
const MORE = ["violence", "self_harm", "illicit", "minor_safety", "unheard_of"];
const randomSettings = () => ({
	enabled: maybe(0.9, () => random() < 0.93),
	providerIds: maybe(0.9, () => some(["p1", "p2"], 0.7)),
	sampleRatePercent: maybe(0.4, () => pick([0, 30, 99.5, 100])),
	enforce: maybe(0.7, () => random() < 0.6),
	enforceProviderIds: maybe(0.5, () => some(["p1", "p2"], 0.4)),
	enforceSampleRatePercent: maybe(0.4, () => pick([0, 50, 100])),
	devPassEnforceProviderIds: maybe(0.3, () => some(["p1", "p2"])),
	enforceEnterprise: maybe(0.5, () => random() < 0.5),
	classifier: maybe(0.8, () => pick(NAMES)),
	shadowClassifiers: maybe(0.6, () => [...some(NAMES), ...some(NAMES, 0.2)]),
	decidingFailureFallback: maybe(0.6, () =>
		pick(["off", "monitor", "enforce"]),
	),
	decidingFailureFallbackGroups: maybe(0.3, () => some(GROUPS)),
	internalScope: maybe(0.5, () => pick(["full", "latest_turn"])),
	openaiScope: maybe(0.3, () => pick(["full", "latest_turn"])),
	moderateImages: maybe(0.4, () => random() < 0.5),
	blockGroups: maybe(0.6, () => (random() < 0.2 ? null : some(GROUPS))),
	additionalBlockGroups: maybe(0.5, () => some(MORE)),
	csamScoreThreshold: maybe(0.4, () => pick([0, 0.01, 0.2, 1])),
	csamBlockScoreThreshold: maybe(0.4, () => pick([0.05, 0.3, 0.95])),
	lowTrustImageMinorsThreshold: maybe(0.2, () => 0.4),
	preserveFlaggedPayloads: maybe(0.3, () => random() < 0.5),
	preserveFlaggedPayloadsEnterprise: maybe(0.3, () => random() < 0.5),
	preserveFlaggedGroups: maybe(0.3, () => some(GROUPS)),
	preserveFlaggedImages: maybe(0.3, () => random() < 0.5),
	hashFlaggedPayloadImages: maybe(0.3, () => random() < 0.5),
	preserveImagesMinorsThreshold: maybe(0.2, () => 0.6),
	childSafetyReview: maybe(0.4, () => ({
		enabled: random() < 0.5,
		openaiMinorsThreshold: maybe(0.5, () => 0.7),
		autoSuspendMinHits: maybe(0.5, () => 5),
	})),
	lowTrustSexualImages: maybe(0.6, () => ({
		enabled: maybe(0.8, () => random() < 0.8),
		maxOrgAgeDays: maybe(0.4, () => pick([0, 10, 400])),
		minLifetimeSpend: maybe(0.4, () => pick([0, 20])),
		sexualThreshold: maybe(0.4, () => 0.3),
	})),
});
const DAY = 86_400_000;
const randomOrganization = () => ({
	id: "org",
	plan: pick(["free", "pro", "enterprise"]),
	kind: pick(["default", "devpass"]),
	createdAt: NOW - pick([0, 1, 8, 29.99, 31, 95, 400]) * DAY,
	trustTierOverride: pick([null, null, null, 0, 2, 4]),
	contentFilterTierOverride: pick([null, null, null, 0, 3, 7, -2]),
	contentFilterLogOnly: random() < 0.15,
	contentFilterExempt: random() < 0.05,
});
/** The plan as one line, in the order src/safety_tests.blood prints it. */
const planLine = (p) =>
	JSON.stringify([
		...[p.provider, p.tier, p.overridden, p.level, p.exemptReason ?? null],
		...[p.enforce, p.classifier, p.shadowClassifiers],
		...[p.fallback?.mode ?? null, p.fallback?.groups ?? null],
		...[p.internalScope, p.openaiScope, p.moderateImages, p.blockGroups],
		...[p.additionalBlockGroups ?? [], p.csamScoreThreshold],
		...[p.csamBlockScoreThreshold, p.preserveFlaggedPayloads],
		...[p.preserveFlaggedGroups, p.preserveFlaggedImages],
		...[p.preserveImagesMinorsThreshold, p.hashFlaggedPayloadImages],
		...[p.lowTrustImageGate?.sexualThreshold ?? null],
		...[p.lowTrustImageGate?.minorsThreshold ?? null],
		...[p.lowTrustImageGate?.checkPrompt ?? null],
		...[p.childSafetyReview.enabled, p.childSafetyReview.autoSuspend],
		...[p.childSafetyReview.openaiMinorsThreshold],
		...[p.childSafetyReview.autoSuspendMinHits],
	]);

const ODD_SETTINGS = [
	null,
	"",
	"nonsense",
	"[]",
	'{"sampleRatePercent":101}',
	'{"providerIds":["p1"],"blockGroups":["violence"]}',
];
const situation = async (stored) => {
	const hosted = ODD_SETTINGS.includes(stored) || random() < 0.5;
	const eu = random() < 0.1;
	const organization = randomOrganization();
	const images = {
		hasImageInput: random() < 0.3,
		generatesImages: random() < 0.2,
	};
	const draws = [random(), random()];
	globalThis.golden = { spend: pick([0, 5, 60, 150, 1200, 90_000]) };
	process.env.HOSTED = String(hosted);
	process.env.GATEWAY_REGION = eu ? "eu" : "us";
	const settings = eu
		? parseEuContentFilterSettings(stored)
		: parseContentFilterSettings(stored);
	let turn = 0;
	const plan = await tiered.resolveTieredContentFilterPlan(
		organization,
		"p1",
		settings,
		() => draws[turn++],
		images,
	);
	process.env.GATEWAY_REGION = "us";
	return {
		given: {
			stored,
			hosted,
			eu,
			organization,
			images,
			draws,
			spend: globalThis.golden.spend,
		},
		plan,
	};
};
const plans = [];
for (const stored of ODD_SETTINGS) {
	const { given, plan } = await situation(stored);
	plans.push({ ...given, plan: plan && planLine(plan) });
}
while (plans.length < 260) {
	const { given, plan } = await situation(JSON.stringify(randomSettings()));
	// Most requests are not looked at. A few of those will do.
	if (plan || random() < 0.2) {
		plans.push({ ...given, plan: plan && planLine(plan) });
	}
}
const bars = [];
for (const strict of [undefined, "", " 0.3 ", "1.5", "x", "0", "0.95"]) {
	for (const lenient of [undefined, "0.4", "-1", "1e-1", "1"]) {
		for (const [name, value] of [
			["STRICT", strict],
			["LENIENT", lenient],
		]) {
			const key = `LLM_CONTENT_FILTER_TIER_${name}_SCORE_THRESHOLD`;
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}
		const found = tiered.getContentFilterScoreThresholds();
		bars.push([strict ?? null, lenient ?? null, found.strict, found.lenient]);
	}
}
delete process.env.LLM_CONTENT_FILTER_TIER_STRICT_SCORE_THRESHOLD;
delete process.env.LLM_CONTENT_FILTER_TIER_LENIENT_SCORE_THRESHOLD;
save("plans", { now: NOW, plans, bars });

// Verdicts

const CATEGORIES = [
	...["sexual", "sexual/minors", "violence", "violence/graphic", "hate"],
	...["self-harm/intent", "illicit", "new-one"],
];
const RULES = [
	...["minor_content", "grooming_x", "nudify_tool", "malware_build"],
	...["model_harm", "impersonation_of_minor", "unheard_of"],
];
const SCORES = [0, 0.005, 0.01, 0.03, 0.2, 0.49, 0.5, 0.51, 0.9, 0.93, 1];
const moderation = (kind) => ({
	flagged: pick([true, false, undefined]),
	categories: Object.fromEntries(
		some(CATEGORIES, 0.3).map((name) => [name, random() < 0.4]),
	),
	category_scores: Object.fromEntries(
		some(CATEGORIES, 0.5).map((name) => [
			name,
			random() < 0.05 ? null : random() < 0.6 ? pick(SCORES) : random() / 50,
		]),
	),
	input_type: kind,
});
const verdict = () =>
	internal.toInternalModerationResult({
		tags: some(["sexual_content", "malware_cyber", "topic"], 0.4),
		block: random() < 0.5,
		reasons: some([...RULES, "signal:x"], 0.25),
	});
const failure = (source) => ({
	source,
	kind: "network",
	message: "fetch failed",
});
const check = (classifier) => {
	const text = Array.from({ length: pick([0, 1, 1, 2]) }, () =>
		classifier === "internal" ? verdict() : moderation("text"),
	);
	const images = Array.from({ length: pick([0, 0, 1]) }, () =>
		moderation("image"),
	);
	const results = [...text, ...images];
	return {
		classifier,
		flagged: false,
		model: "m",
		upstreamRequestId: null,
		results,
		responses: results.length > 0 ? [{ model: "m", results }] : [],
		errors:
			maybe(0.2, () =>
				Array.from({ length: pick([1, 7]) }, () => failure(classifier)),
			) ?? [],
		partialModerationFailed: maybe(0.2, () => true),
		durationMs: 12,
		classifierDurationMs: classifier === "openai" ? undefined : 5,
		classifierRequests: classifier === "internal" ? text.length : undefined,
		imageDurationMs: images.length > 0 ? 9 : undefined,
		textCheck: maybe(0.8, () => ({
			expected: text.length + pick([0, 0, 1]),
			scored: text.length,
			results: text,
		})),
	};
};
const verdicts = [];
while (verdicts.length < 105) {
	const stored = JSON.stringify({
		...randomSettings(),
		enabled: true,
		providerIds: ["p1"],
		sampleRatePercent: 100,
	});
	const { given, plan } = await situation(stored);
	if (!plan) {
		continue;
	}
	const deciding = check(plan.classifier);
	const shadows = plan.shadowClassifiers.map(check);
	let outcome = await classifiers.evaluateContentFilterWithClassifiers({
		plan,
		messages: [],
		context: {},
		imagesAllowed: true,
		classifierAllowed: () => true,
		existing: deciding,
	});
	if (plan.lowTrustImageGate) {
		outcome = lowTrust.applyLowTrustImageGate(outcome, plan.lowTrustImageGate);
	}
	if (plan.fallback && standIns.lacksDecidingTextVerdict(plan, outcome)) {
		const texts = new standIns.ShadowTextVerdicts(plan);
		for (const shadow of shadows) {
			texts.report(shadow.classifier, shadow.textCheck ?? null);
		}
		outcome = await standIns.withFallbackVerdict(
			plan,
			plan.fallback,
			outcome,
			texts,
			undefined,
		);
	}
	const blocked = tiered.isContentFilterBlocked(outcome.evaluation);
	const message = tiered.getContentFilterEvaluationMessage(
		plan,
		outcome.evaluation,
	);
	outcome = classifiers.withShadowVerdicts(plan, outcome, shadows);
	verdicts.push({
		given,
		checks: [deciding, ...shadows],
		evaluation: outcome.evaluation,
		blocked,
		message,
	});
}
save("verdicts", { now: NOW, verdicts });

// What classifiers read, and the internal one's answers

const WIDE = "Grüße, 世界 👋🏽 ";
/** Long texts by what they repeat, so that the file stays small. */
const repeats = new Map();
const long = (unit, times) => {
	const whole = unit.repeat(times);
	repeats.set(whole, { repeat: [unit, times] });
	return whole;
};
const text = (message) => ({ type: "text", text: message });
const call = {
	id: "call_1",
	type: "function",
	function: { name: "look", arguments: '{"a":"\\n"}' },
};
const conversations = [
	[],
	[{ role: "user", content: "" }],
	[{ role: "user", content: " \u00a0\ufeff\n " }],
	[{ role: "user", content: " \u3000hello\u2028" }],
	[
		{ role: "system", content: "Be brief." },
		{ role: "user", content: "One" },
		{ role: "assistant", content: null, tool_calls: [call] },
		{ role: "tool", content: "found\nit", tool_call_id: "call_1" },
		{ role: "user", content: [text(" a "), text(" "), text("b")] },
	],
	[
		{ role: "user", content: "One" },
		{ role: "assistant", content: "Two" },
	],
	[
		{ role: "assistant", content: "Two", tool_calls: [] },
		{
			role: "user",
			content: [
				text("look"),
				{ type: "image_url", image_url: { url: "https://a.test/b.png" } },
				{ type: "tool_use", id: "x", name: "go", input: { b: [1, "é"] } },
				{ type: "tool_use", id: "y", name: "stop" },
				{ type: "tool_result", tool_use_id: "x", content: " done " },
				{ type: "tool_result", tool_use_id: "x", content: [text("no")] },
				{
					type: "image",
					source: { type: "base64", media_type: "image/png", data: "AAAA" },
				},
			],
		},
		{ role: "system", content: "Late rules" },
	],
	[
		{ role: "system", content: long(WIDE, 1200) },
		{ role: "user", content: long(WIDE, 2300) },
	],
	[
		{ role: "system", content: long(WIDE, 4000) },
		{ role: "user", content: "short" },
	],
	[
		{ role: "user", content: long(WIDE, 6000) },
		{ role: "assistant", content: long("x", 65_530) },
		{ role: "user", content: long(WIDE, 5000) },
	],
	[{ role: "user", content: long(WIDE, 10_500) }],
	// So close to the limit that no room is left for the system prompt, or next to none.
	...[65_528, 65_526, 65_525, 65_520].map((length) => [
		{ role: "system", content: "Be brief." },
		{ role: "user", content: long("y", length) },
	]),
];
/** Long texts are told by their hash: length in bytes, start and end. */
const brief = (list) =>
	list.map((piece) => {
		const bytes = Buffer.from(piece);
		return bytes.length < 200
			? piece
			: [bytes.length, piece.slice(0, 20), piece.slice(-20)];
	});
const OK = { status: 200 };
const said = (body, how = OK) => ({ ...how, body: JSON.stringify(body) });
const blocking = {
	tags: ["sexual_content", "sexual_content", "malware_cyber"],
	block: true,
	score: 0.97,
	reasons: ["minor_content", "signal:young", 4],
	fingerprint: "abc",
};
const LONG = `${"é👋  \n".repeat(90)}`;
const answers = [
	[said(blocking)],
	[said({ block: true })],
	[said({ block: false, tags: ["topic"], score: 0.1, reasons: ["a"] })],
	[said({ block: false, flagged: "own", categories: 1, rules: [] })],
	[said({ block: true, rules: "own" })],
	[said({ tags: "none" })],
	[said({})],
	[said([1])],
	[said({ block: false, truncated: true })],
	[said(null)],
	[said("text")],
	[{ status: 200, body: "" }],
	[{ status: 200, body: "<html>" }],
	[said({ error: { message: "too big", code: "large" } }, { status: 413 })],
	[said({ error: { message: 5, code: 6 }, message: "x" }, { status: 400 })],
	[said({ error: "no", message: " a\n b " }, { status: 429 })],
	[said({ error: { message: null }, message: LONG }, { status: 500 })],
	[said({ message: "" }, { status: 503 })],
	[{ status: 502, body: `<HTML><Title>Bad  gateway</TITLE>${LONG}` }],
	[{ status: 502, body: `<title></title>${LONG}` }],
	[{ status: 502, body: `${"a".repeat(198)}👋b` }],
	[{ status: 502, body: `${"a".repeat(199)}👋` }],
	[{ status: 502, body: "a".repeat(200) }],
	[{ status: 502, body: "" }],
	[{ status: 304, body: "" }],
	[{ refused: true }],
	[{ odd: true }],
	[{ late: true }],
	[said(blocking), said({ block: false }), { status: 500, body: "" }],
	[said(blocking), { late: true }, said({ block: false })],
	[{ refused: true }, { status: 500, body: "" }, { late: true }],
];
let expire = () => {};
AbortSignal.timeout = () => {
	const controller = new AbortController();
	expire = () => {
		const reason = new DOMException("timed out", "TimeoutError");
		controller.abort(reason);
		throw reason;
	};
	return controller.signal;
};
const sent = [];
let script = [];
globalThis.fetch = async (url, { method, headers, body, redirect }) => {
	const answer = script[sent.length % script.length];
	sent.push({ url, method, headers, body, redirect });
	if (answer.refused) {
		throw new TypeError("fetch failed", {
			cause: Object.assign(new Error("connect ECONNREFUSED 10.0.0.1:80"), {
				code: "ECONNREFUSED",
			}),
		});
	}
	if (answer.odd) {
		throw new Error("odd");
	}
	if (answer.late) {
		// The others have answered by then.
		await new Promise((resolve) => setTimeout(resolve, 5));
		expire();
	}
	return new Response(answer.status === 304 ? null : answer.body, {
		status: answer.status,
	});
};
const context = { requestId: "r", organizationId: "o" };
const readings = [];
for (const messages of conversations) {
	script = [said({ block: false })];
	const asked = {};
	for (const scope of ["full", "latest_turn"]) {
		sent.length = 0;
		await internal.checkInternalContentFilter(
			messages,
			context,
			undefined,
			scope,
		);
		asked[scope] = brief(sent.map(({ body }) => JSON.parse(body).prompt));
	}
	readings.push({
		messages: messages.map((message) => ({
			...message,
			content: repeats.get(message.content) ?? message.content,
		})),
		internal: asked,
		openai: Object.fromEntries(
			["full", "latest_turn"].map((scope) => [
				scope,
				brief(openai.buildOpenAIContentFilterTextChunks(messages, scope)),
			]),
		),
		images: openai
			.buildOpenAIContentFilterImageInputs(messages)
			.map(([part]) => part.image_url.url),
	});
}
sent.length = 0;
script = [said({ block: false })];
await internal.checkInternalContentFilter(
	[{ role: "user", content: 'a "b"\u0001é\u2028' }],
	context,
);
const request = sent[0];
const checks = [];
for (const list of answers) {
	for (const region of ["us", "eu"]) {
		script = list;
		sent.length = 0;
		process.env.GATEWAY_REGION = region;
		const { model, upstreamRequestId, ...found } =
			await internal.checkInternalContentFilter(
				[{ role: "user", content: "z".repeat(65_536 * (list.length - 1) + 9) }],
				context,
				undefined,
				"full",
			);
		checks.push({ eu: region === "eu", answers: list, found });
	}
}
process.env.GATEWAY_REGION = "us";
save("checks", { readings, request, checks });

// The filter for everybody

const everybody = await import(`${tools}/check-content-filter.js`);
const VARIABLES = {
	LLM_CONTENT_FILTER_MODE: [
		"monitor",
		"enabled",
		"openai",
		"off",
		"",
		"ENABLED",
	],
	LLM_CONTENT_FILTER_METHOD: [
		undefined,
		"keywords",
		"openai",
		"jev",
		"internal",
		"other",
	],
	LLM_CONTENT_FILTER_MODELS: [
		undefined,
		"",
		" ,",
		" GPT-4o-mini , m2",
		"m2,,m3",
	],
	LLM_CONTENT_FILTER_KEYWORDS: [
		undefined,
		" , ",
		"Forbidden, bad word ",
		"ΟΔΟΣ,ÉCLAIR",
		"\u0130stanbul,\u00a0straße\u00a0",
		"a  b",
	],
};
const SAID = [
	"a FORBIDDEN thing",
	"harmless",
	"bad\nword",
	"οδοσ και ΟΔΟΣ.",
	"οδος",
	"ΟΔΟΣ'Α",
	"éclair",
	"i\u0307STANBUL",
	"STRASSE Straße",
	[
		{ type: "text", text: "BAD" },
		{ type: "text", text: "word" },
	],
	[
		{ type: "text", text: "a" },
		{ type: "image_url", image_url: { url: "x" } },
	],
	[
		{ type: "text", text: "A" },
		{ type: "image_url", image_url: { url: "x" } },
		{ type: "text", text: "B" },
	],
	"",
	null,
	[],
];
const everybodys = [];
for (let i = 0; i < 500; i++) {
	const env = {};
	for (const [name, values] of Object.entries(VARIABLES)) {
		const value = pick(
			name.endsWith("MODE") ? values.slice(0, random() < 0.8 ? 3 : 6) : values,
		);
		delete process.env[name];
		if (value !== undefined) {
			env[name] = process.env[name] = value;
		}
	}
	const messages = some(SAID, 0.15).map((content) => ({
		role: "user",
		content,
	}));
	const model = pick(["gpt-4o-mini", " M2 ", "m3", "other"]);
	everybodys.push({
		env,
		model,
		messages,
		mode: everybody.getContentFilterMode(),
		method: everybody.getContentFilterMethod(),
		applies: everybody.shouldApplyContentFilterToModel(model),
		finds: everybody.checkContentFilter(messages) !== null,
	});
}
save("env", everybodys);

// What is kept of a flagged request, and what opens a case

const { buildFlaggedPayload } = await import(`${tools}/flagged-payload.js`);
const { detectChildSafetyHit } = await import(
	`${tools}/child-safety-review.js`
);
const { isChildSafetyHitPattern, normalizeChildSafetyReviewSettings } =
	await import(`${WT}/packages/shared/dist/index.js`);
const { encryptFlaggedPayload } = await import(
	`${WT}/packages/shared/dist/flagged-payload-crypto.js`
);
const BASE64 = Buffer.from("A picture, or so it says. ".repeat(20)).toString(
	"base64",
);
const deep = (levels, value) =>
	levels === 0 ? value : { a: deep(levels - 1, value) };
const user = (...content) => ({ role: "user", content });
const image = (url) => ({ type: "image_url", image_url: { url } });
const PAYLOADS = [
	[],
	[{ role: "user", content: 'plain äöü 😀 \u2028 "quoted"' }],
	[
		{ role: "system", content: "Be brief.", name: "" },
		{ role: "user", content: "hi", name: "anna" },
		{ role: "assistant", content: null },
	],
	[
		user(
			{ type: "text", text: "Look" },
			image("data:image/png;base64,iVBORw0KGgo="),
			image(" DATA:image/PNG;charset=x;BASE64,iVBO Rw0-_"),
			image("data:,percent%20encoded%C3%A9 é"),
			image("data:no comma"),
			image("https://u:p@Example.com:443/a/../b c.png?sig=secret#f"),
			image("http://host:8080"),
			image(`https://long.example/${"x".repeat(3000)}`),
			image("not a url"),
			image("blob:https://example.com/1"),
		),
	],
	[
		user(
			{
				type: "image",
				source: { type: "base64", media_type: "image/gif", data: "R0lGOD" },
			},
			{ type: "input_audio", input_audio: { format: "wav", data: "UklGRg==" } },
			{ type: "file", file: { filename: "a.pdf", file_data: "JVBERi0=" } },
			{ type: "file", file: { file_id: "file-1" } },
			{
				type: "file",
				file: { file_data: "data:application/pdf;base64,JVBERi0=" },
			},
			{ type: "surprise", x: 1 },
		),
	],
	[
		{
			role: "assistant",
			content: "",
			tool_calls: [
				{
					function: {
						name: "f",
						arguments: `{"b":1,"2":"x","img":"${BASE64}"}`,
					},
				},
				{ function: { name: "g", arguments: '{"cut' } },
				{ function: { name: "h", arguments: `"${BASE64}"` } },
				{ function: { name: "i", arguments: BASE64 } },
			],
		},
		{
			role: "tool",
			content: '[1, {"image_url": {"url": "https://a.example/x?y"}}]',
		},
		{ role: "tool", content: "plain result", tool_calls: [] },
		{ role: "tool", content: "data:image/png;base64,iVBORw0KGgo=" },
	],
	[
		{
			role: "user",
			content: [
				{
					type: "tool_use",
					name: "n",
					input: {
						z: deep(33, "x"),
						list: [1, null, true, "s", { input_audio: { data: "AAAA" } }],
						source: {
							source: { type: "base64", data: "AAAA", media_type: "image/png" },
							type: "image",
						},
						web: {
							type: "document",
							source: { type: "url", url: "ftp://x/y" },
						},
						neither: { source: { type: "text", data: "x" }, image_url: "y" },
					},
				},
				{ type: "tool_result", content: `{"data":"${"A".repeat(511)}"}` },
				{ type: "tool_result", content: [{ type: "text", text: BASE64 }] },
				{ type: "tool_result" },
			],
			anthropic_native_blocks: [
				{
					type: "tool_result",
					content: [
						{ type: "image", source: { type: "url", url: "https://a" } },
						{ type: "image", source: { type: "base64", data: "AA" } },
						{ type: "image", source: { type: "file" } },
						deep(6, { type: "image", source: { type: "url", url: "b" } }),
					],
				},
			],
		},
	],
	Array.from({ length: 9 }, (_, i) => ({
		role: i % 2 ? "assistant" : "user",
		content: `Message ${i} ${"é".repeat(60)}`,
	})),
	[{ role: "user", content: 'ü"\\\n'.repeat(400) }],
];
const kept = PAYLOADS.flatMap((messages) =>
	[undefined, 700, 1200].map((most) => {
		const { json, truncated, imageCount } = buildFlaggedPayload(messages, most);
		return { messages, most, json, truncated, images: imageCount };
	}),
);
process.env.GATEWAY_API_KEY_HASH_SECRET = "golden-hash-secret";
const seals = ["", "Grüße", "x".repeat(5000)].map((plain, i) => ({
	plain,
	row: `row-${i}`,
	organization: `org-${i}`,
	sealed: encryptFlaggedPayload(plain, `row-${i}`, `org-${i}`),
}));
const SCORE = [0, 0.3, 0.89, 0.9, 0.97];
const hits = [];
for (let i = 0; i < 300; i++) {
	const checks = some(NAMES, 0.7).map((classifier) => ({
		classifier,
		errors: [],
		results: some([0, 1, 2]).map(() => ({
			...maybe(0.5, () => ({ input_type: "image" })),
			category_scores: {
				...maybe(0.8, () => ({ sexual: pick(SCORE) })),
				...maybe(0.8, () => ({ "sexual/minors": pick(SCORE) })),
			},
		})),
		responses:
			maybe(0.7, () => [
				{
					model: pick(["internal-classifier", "internal-classifier", "other"]),
					results: some([0, 1, 2], 0.7).map(() => ({
						block: pick([true, true, false]),
						score: pick([0.2, 0.95, "high", undefined]),
						reasons: pick([
							["minor_content"],
							["nudify_x", 3],
							["grooming_y"],
							null,
						]),
					})),
				},
			]) ?? [],
	}));
	const bars = normalizeChildSafetyReviewSettings({
		enabled: true,
		autoSuspend: true,
		openaiMinorsThreshold: pick([0.5, 0.9]),
	});
	hits.push({
		checks,
		minors: bars.openaiMinorsThreshold,
		hit: detectChildSafetyHit(checks, bars),
	});
}
const patterns = [];
for (const [least, percent] of [
	[3, 1],
	[1, 100],
	[5, 0],
]) {
	for (const counts of [
		[1, 0, 0],
		[2, 2, 0],
		[2, 2, 150],
		[2, 2, 250],
		[3, 0, 0],
		[4, 3, 1],
	]) {
		const [hitRequests, settledHitRequests, settledRequests] = counts;
		patterns.push([
			...[least, percent, ...counts],
			isChildSafetyHitPattern(
				{ autoSuspendMinHits: least, autoSuspendMinHitRatePercent: percent },
				{ hitRequests, settledHitRequests, settledRequests },
			),
		]);
	}
}
save("flagged", { kept, seals, hits, patterns });
process.exit(0);
