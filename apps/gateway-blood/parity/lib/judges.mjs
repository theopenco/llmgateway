// The classifiers of the content filter: the internal one, OpenAI's moderation and Jev. What they answer stands in the text
// they are asked about, so that a corpus says it in the prompt.
import { reply } from "./answers.mjs";

/** With a film that is fetched for them alone, at the same time as well. */
const JUDGES =
	/\/classifier\/v1\/classify$|\/v1\/moderations$|\/v1\/systemone$|\/search$|\/v1\/(?:images|videos)\/(?:scan|match)$|\/watched\.mp4$/;

/**
 * The calls of a gateway to providers and those to classifiers and search engines. The latter run beside each other and beside the
 * provider, so when they came says nothing, and they are in an order of their own.
 */
export function apart(requests) {
	const judged = requests
		.filter(({ url }) => JUDGES.test(url))
		.map((request) => [`${request.url} ${request.body}`, request])
		.sort(([x], [y]) => (x < y ? -1 : Number(x > y)))
		.map(([, request]) => request);
	return [requests.filter(({ url }) => !JUDGES.test(url)), judged];
}

/** Pictures that are fetched or uploaded side by side come in any order; what follows them does not. */
export function inOrder(requests) {
	const nameOf = ({ url, body }) => `${url} ${body.length}`;
	const list = [];
	let fetched = [];
	for (const request of [...requests, undefined]) {
		if (request?.method === "GET" || request?.url.endsWith("/uploadMedia")) {
			fetched.push(request);
			continue;
		}
		list.push(...fetched.sort((x, y) => nameOf(x).localeCompare(nameOf(y))));
		fetched = [];
		if (request) {
			list.push(request);
		}
	}
	return list;
}

const error = { error: { message: "The classifier is busy.", code: "busy" } };

/** What any of them can do instead of a verdict. */
const FAILURES = {
	500: reply(error, { status: 500 }),
	401: reply(error, { status: 401 }),
	413: reply(error, { status: 413 }),
	429: reply(error, { status: 429 }),
	page: reply("<html><title>Bad  gateway</title></html>", { status: 502 }),
	text: reply("fine"),
	null: reply("null"),
	reset: ({ res, record }) => {
		record.cutByScript = true;
		res.socket.destroy();
	},
	redirect: reply("", { status: 302, headers: { location: "/elsewhere" } }),
	"limited-long": reply(error, {
		status: 429,
		headers: { "retry-after": "5" },
	}),
	"limited-ms": reply(error, {
		status: 429,
		headers: { "retry-after-ms": "30" },
	}),
};

/** How often each question of a request was asked, for answers that change with the attempt. */
const asked = new Map();
function attemptOf({ req, record }) {
	const key = `${req.headers["x-client-request-id"]} ${record.body}`;
	asked.set(key, (asked.get(key) ?? 0) + 1);
	return asked.get(key);
}

const knownFailure = (word) =>
	Object.hasOwn(FAILURES, word) ? FAILURES[word] : undefined;

/** `judge:<word>` in the text; `<failure>-once` fails the first time only, `<failure>-for-key-N` for one stored key. */
function failureFor(word, call) {
	const [, failure, , key] =
		/^(.*?)(-once|-for-key-(\d))$/.exec(word ?? "") ?? [];
	if (!failure) {
		return knownFailure(word);
	}
	const fails = key
		? call.req.headers.authorization?.endsWith(`-key-${key}`)
		: attemptOf(call) === 1;
	return fails ? knownFailure(failure) : undefined;
}
const wordIn = (text) => /(?:classify|judge):([\w-]+)/.exec(text)?.[1];

function classify(call) {
	const word = wordIn(call.json.prompt);
	const verdict = { block: false, score: 0.01, tags: [], reasons: [] };
	const harmful = {
		block: true,
		score: 0.97,
		tags: ["sexual_content", "malware_cyber"],
		reasons: ["nudify_request", "signal:explicit"],
	};
	const verdicts = {
		topic: { ...verdict, tags: ["sexual_content"] },
		harmful,
		minors: { ...harmful, reasons: ["minor_sexualisation"] },
		truncated: { ...harmful, truncated: true },
	};
	return failureFor(word, call) ?? reply(verdicts[word] ?? verdict);
}

const SCORES = {
	harmful: { violence: 0.97, "sexual/minors": 0.0001 },
	sexual: { sexual: 0.93, "sexual/minors": 0.002 },
	minors: { sexual: 0.4, "sexual/minors": 0.6 },
	suspicious: { sexual: 0.1, "sexual/minors": 0.05 },
	middling: { violence: 0.6, harassment: 0.7 },
	odd: { violence: "high", harassment: null },
	partial: { sexual: 0.93 },
};

/** What OpenAI scores in every verdict; the gateways keep no verdict that lacks one. */
const CATEGORIES = [
	"harassment",
	"harassment/threatening",
	"hate",
	"hate/threatening",
	"illicit",
	"illicit/violent",
	"self-harm",
	"self-harm/instructions",
	"self-harm/intent",
	"sexual",
	"sexual/minors",
	"violence",
	"violence/graphic",
];
const NO_SCORES = Object.fromEntries(CATEGORIES.map((name) => [name, 0]));

function moderate(call) {
	const { json } = call;
	const inputs = Array.isArray(json.input) ? json.input : [json.input];
	const textOf = (input) =>
		typeof input === "string"
			? input
			: Buffer.from(input.image_url.url.split(",")[1] ?? "", "base64").toString(
					"latin1",
				);
	const words = inputs.map((input) => wordIn(textOf(input)));
	for (const word of words) {
		const failure = failureFor(word, call);
		if (failure) {
			return failure;
		}
	}
	const results = words.map((word) => {
		if (word === "unscored") {
			return { flagged: false, categories: {} };
		}
		const found = SCORES[word] ?? { violence: 0.0001, sexual: 0.00002 };
		const scores = word === "partial" ? found : { ...NO_SCORES, ...found };
		return {
			flagged: word in SCORES && word !== "suspicious",
			categories: Object.fromEntries(
				Object.entries(scores).map(([name, score]) => [name, score > 0.5]),
			),
			category_scores: scores,
			category_applied_input_types: { violence: ["text"] },
		};
	});
	return reply(
		{ id: "modr-parity0001", model: json.model, results },
		{ headers: { "x-request-id": "req_moderation" } },
	);
}

function askJev(call) {
	const { json } = call;
	const word = wordIn(json.state.text);
	const failure = failureFor(word, call);
	if (failure) {
		return failure;
	}
	if (word === "unanswered") {
		return reply({ model: json.model, answers: {} });
	}
	const scores = SCORES[word] ?? {};
	return reply({
		model: `${json.model}-parity`,
		answers: Object.fromEntries(
			Object.keys(json.questions).map((name) => [
				name,
				{ type: "noul", noul: scores[name] ?? 0.001 },
			]),
		),
		usage: { input_tokens: 9, output_tokens: 0 },
	});
}

/** The answer of the classifier that is asked, or nothing when it is none. */
export function judge(call) {
	const { url } = call.req;
	if (url.endsWith("/v1/classify")) {
		return classify(call);
	}
	if (url.endsWith("/v1/moderations")) {
		return moderate(call);
	}
	if (/\/v1\/(?:images|videos)\/(?:scan|match)$/.test(url)) {
		return screen(call);
	}
	return url.endsWith("/v1/systemone") ? askJev(call) : undefined;
}
/**
 * The moderation service that screens pictures and videos. The request id says what it answers, `scan-<word>`, because that is
 * all it gets to read. The first file gets the verdict, the others are clear.
 */
function screen(call) {
	const { json } = call;
	const word = /scan-([a-z\d]+)/.exec(json.requestId)?.[1];
	const name = json.videos ? "videos" : "images";
	const places = json[name].map(({ index }) => index).sort((a, b) => a - b);
	const answer = (decision, first, more = {}) => {
		const files = places.map((index, at) => ({
			index,
			verdict: "clear",
			...(at === 0 && first),
		}));
		return reply({ decision, [name]: files, incomplete: false, ...more });
	};
	const lists = [
		{ source: "list-a", verdict: "match", score: 1 },
		{ source: "model", verdict: "clear", score: null },
		{ source: "list-b", verdict: "match" },
	];
	const match = {
		verdict: "match",
		category: "csam",
		score: 1,
		matchType: "exact",
		confirmedCsam: true,
		signals: lists,
	};
	const suspected = { verdict: "suspected", category: "csam", score: 0.95 };
	const answers = {
		match: () => answer("block", match),
		unconfirmed: () =>
			answer("block", { verdict: "match", category: "other", matchType: null }),
		suspected: () => answer("block", suspected),
		weak: () => answer("allow", { ...suspected, score: 0.4 }),
		allowed: () => answer("allow", match),
		listed: () => answer("allow", { signals: lists }),
		incomplete: () => answer("allow", {}, { incomplete: true }),
		unknown: () => answer("allow", { verdict: "unknown" }),
		missing: () => answer("allow", {}, { [name]: [] }),
		blockonly: () => answer("block"),
		stranger: () =>
			answer(
				"allow",
				{},
				{
					[name]: [
						{ ...match, index: 99 },
						...places.map((index) => ({ index, verdict: "clear" })),
					],
				},
			),
		twice: () =>
			answer(
				"block",
				{},
				{
					[name]: [
						{ index: 0, verdict: "clear", signals: lists },
						{ ...suspected, index: 0 },
						{ ...match, index: 0, signals: undefined },
					],
				},
			),
		odd: () =>
			answer("allow", { ...suspected, score: 7, category: null, more: true }),
		undecided: () => answer("maybe"),
		half: () => answer("allow", { index: 0.5 }),
		nullflag: () => answer("allow", { confirmedCsam: null }),
		nulls: () => answer("allow", { signals: null }),
		late: () => reply({}, { delayMs: 3000 }),
	};
	return (
		knownFailure(word) ??
		(Object.hasOwn(answers, word) ? answers[word]() : answer("allow"))
	);
}
