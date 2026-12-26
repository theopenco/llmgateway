// Golden cases for gateway.svc_errors: services-errors.json. What the compiled TypeScript answers when providers fail:
// every error golden/failure knows, under every provider's name and under every status, and how long it says to wait.
// Needs no server but a small one of its own. Run through generate.sh.
import { writeFileSync } from "node:fs";
import { createServer } from "node:net";

import { bodies, worded } from "../failure/bodies.mjs";

process.env.NODE_ENV = "development";
process.env.LOG_LEVEL = "fatal";
process.env.TZ = "UTC";
process.env.AI_TIMEOUT_MS = "400";
const { WT, TESTDATA } = process.env;
const load = async (path) => await import(`${WT}/${path}`);
const { providers } = await load("packages/models/dist/index.js");
const { getFinishReasonFromError } = await load(
	"apps/gateway/dist/chat/tools/get-finish-reason-from-error.js",
);
const { providerAccountErrorResponse } = await load(
	"apps/gateway/dist/lib/provider-account-errors.js",
);
const stealth = await load("apps/gateway/dist/lib/stealth-provider-errors.js");
const { parseRetryAfterMs } = await load(
	"apps/gateway/dist/chat/tools/openai-content-filter.js",
);
const { parseBufferedResponse } = await load(
	"apps/gateway/dist/lib/parse-buffered-response.js",
);
const { fetchBufferedProvider } = await load(
	"apps/gateway/dist/lib/fetch-provider.js",
);

/** GOLDEN_SCALE=5 tries every error under every status. */
const SCALE = Number(process.env.GOLDEN_SCALE) || 1;
const texts = [...new Set([...bodies.map(([, body]) => body), ...worded, ""])];
const STATUSES = [
	400, 401, 402, 403, 404, 405, 408, 409, 413, 422, 429, 500, 503, 529,
];
const WAITS = [
	{},
	{ "retry-after": "12" },
	{ "retry-after": "0" },
	{ "retry-after": "0.2" },
	{ "retry-after": "3600" },
	{ "retry-after-ms": "1500", "retry-after": "40" },
	{ "retry-after-ms": "soon", "retry-after": "54.5" },
];

const answers = [];
const places = new Map();
/** The place of an answer among all different ones. The text of the error stands in it as `{text}`. */
function placeOf(answer, text) {
	const quoted = JSON.stringify(text).slice(1, -1);
	const body = answer && JSON.stringify(answer.body);
	const shown = answer && [
		answer.status,
		text.length > 12 ? body.replaceAll(quoted, "{text}") : body,
		Object.entries(answer.headers),
	];
	const key = JSON.stringify(shown);
	if (!places.has(key)) {
		places.set(key, answers.push(shown) - 1);
	}
	return places.get(key);
}

const cases = [];
function ask(provider, textAt, status, isPlatform, denied, waitAt) {
	const text = texts[textAt];
	const statusText = stealth.canonicalStatusText(status) || "Overloaded";
	const finishReason = getFinishReasonFromError(status, text);
	const answer = providerAccountErrorResponse({
		provider,
		status,
		statusText,
		responseText: text,
		upstreamHeaders: new Headers(WAITS[waitAt]),
		finishReason,
		credentialSource: isPlatform ? "platform" : "byok",
		requestedResourceDenied: denied,
	});
	cases.push([
		providers.findIndex(({ id }) => id === provider),
		textAt,
		status,
		Number(isPlatform),
		Number(denied),
		waitAt,
		placeOf(answer, text),
	]);
}

const isStealth = ({ id }) => stealth.shouldRedactProviderError(id);
const open = providers.find((one) => !isStealth(one)).id;
const hidden = providers.find(isStealth).id;
let turn = 0;
for (let textAt = 0; textAt < texts.length; textAt++) {
	for (let i = 0; i < 3 * SCALE; i++) {
		const status = STATUSES[turn++ % STATUSES.length];
		ask(open, textAt, status, true, false, turn % WAITS.length);
		ask(open, textAt, status, false, false, turn % WAITS.length);
	}
	ask(hidden, textAt, STATUSES[turn % STATUSES.length], false, false, 0);
}
// The provider's own errors with their own status, and what each provider is called.
for (const [status, body] of bodies) {
	const textAt = texts.indexOf(body);
	ask(open, textAt, status, true, false, 1);
	ask(open, textAt, status, false, false, 1);
	ask(hidden, textAt, status, false, false, 1);
	ask(open, textAt, status, true, true, 1);
}
for (const { id } of providers) {
	for (const status of [401, 429, 404, 500]) {
		ask(id, turn++ % texts.length, status, false, false, turn % WAITS.length);
		ask(id, turn++ % texts.length, status, true, false, turn % WAITS.length);
	}
}

const words = providers.flatMap(({ id }) =>
	[404, 529].map((status) => {
		const { message, responseText } = stealth.buildUpstreamErrorClientPayload(
			id,
			status,
			"Their words",
			"why it failed",
		);
		return [
			id,
			status,
			message,
			responseText,
			stealth.clientFacingUpstreamErrorMessage(id, status, "why it failed"),
		];
	}),
);

const NOW = Date.UTC(2026, 11, 25, 12, 0, 0);
const DATES = [
	"Fri, 25 Dec 2026 12:00:30 GMT",
	"Friday, 25-Dec-26 12:01:00 GMT",
	"Fri Dec 25 12:02:00 2026",
	"Fri, 25 Dec 2026 11:59:59 GMT",
	"Fri, 25 Dec 2026 13:00:10 +0100",
	"2026-12-25T12:00:05Z",
	"2026-12-25T12:00:05.250Z",
	"2026-12-26",
	"25 Dec 2026",
	"Sat, 26 Dec 2026 00:00:00 UTC",
	"Fri, 32 Dec 2026 12:00:30 GMT",
	"tomorrow",
];
const NUMBERS = [
	...["0", "1", " 7 ", "1.5", "-1", "-0", "1e2", "0x10", "Infinity", "NaN"],
	...["", " ", "12s", "1,2", "9007199254740993", "1e400", ".5", "5.", "+3"],
];
const waited = [...NUMBERS, ...DATES]
	.flatMap((given) => [
		{ "retry-after": given },
		{ "retry-after-ms": given, "retry-after": "9" },
		{ "retry-after-ms": given },
	])
	.map((headers) => [
		Object.entries(headers),
		parseRetryAfterMs(new Headers(headers), NOW) ?? null,
	]);

/** What a body means: as it came, as text, or something else. */
function worth(text, json) {
	const printed = JSON.stringify(json);
	try {
		if (printed === JSON.stringify(JSON.parse(text))) {
			return "=";
		}
	} catch {}
	return json === text ? "text" : printed;
}
const judged = [
	...texts,
	...['{"data":[1]}', "[]", "1", '"x"', "{}", '{"error":""}', '{"error":{}}'],
].flatMap((text, i) =>
	[200, 299, STATUSES[i % STATUSES.length]].map((status) => {
		const { response, json } = parseBufferedResponse(
			new Response(null, { status, statusText: "As sent" }),
			text,
			(payload) => Array.isArray(payload.data),
			"No data came",
		);
		return [
			...[i < texts.length ? i : text, status],
			...[response.status, response.statusText, worth(text, json)],
		];
	}),
);

/** Whole exchanges: what the provider sends, and how it goes on: it closes, stays silent, or was never there. */
const head = (status, length, more = "") =>
	`HTTP/1.1 ${status}\r\nContent-Type: application/json\r\n${more}Content-Length: ${length}\r\n\r\n`;
const whole = (status, body, more) =>
	`${head(status, body.length, more)}${body}`;
const EXCHANGES = [
	["good", whole("200 Fine", '{"data":[1]}'), "close"],
	["empty object", whole("200 OK", "{}"), "close"],
	["no body", head("200 OK", 0), "close"],
	["no content", "HTTP/1.1 204 No Content\r\n\r\n", "close"],
	["error in it", whole("200 OK", '{"error":{"status":"429"}}'), "close"],
	[
		"mistake in it",
		whole("200 OK", '{"error":{"type":"INVALID_REQUEST"}}'),
		"close",
	],
	[
		"refused",
		whole("400 Bad Request", '{"error":"no"}', "Retry-After: 3\r\n"),
		"close",
	],
	["refused in words", whole("503 Away", "away"), "close"],
	["half an answer", `${head("200 OK", 40)}{"data":`, "close"],
	["half an error", `${head("500 Broken", 40)}{"error":`, "close"],
	["late body", `${head("200 OK", 40)}{"data":`, "wait"],
	["late error", `${head("429 Slow down", 40)}{"error":`, "wait"],
	["silent", "", "wait"],
	["hangs up", "", "close"],
	[
		"elsewhere",
		head("302 Found", 0, "Location: https://other.example/\r\n"),
		"close",
	],
	["nobody", "", "none"],
];
const exchanges = [];
for (const [name, answer, then] of EXCHANGES) {
	const sockets = [];
	const server = createServer((socket) => {
		sockets.push(socket);
		socket.on("error", () => {});
		let asked = "";
		socket.on("data", (chunk) => {
			asked += chunk;
			if (asked.includes("\r\n\r\n")) {
				asked = "";
				if (then === "close") {
					socket.end(answer);
				} else {
					socket.write(answer);
				}
			}
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address();
	if (then === "none") {
		await new Promise((resolve) => server.close(resolve));
	}
	const came = await fetchBufferedProvider(
		`http://127.0.0.1:${port}/v1/things`,
		{ method: "POST", body: "{}" },
		null,
		new AbortController(),
		(payload) => Array.isArray(payload.data),
		"No data came",
	);
	for (const socket of sockets) {
		socket.destroy();
	}
	server.close();
	const { error, response, json, text } = came;
	exchanges.push([
		...[name, answer, then],
		error
			? ["failed", error.name]
			: [
					...["came", response.status, response.statusText],
					...[JSON.stringify(json), text],
				],
	]);
}

const golden = {
	providers: providers.map((one) => [one.id, isStealth(one)]),
	texts,
	waits: WAITS.map((wait) => Object.entries(wait)),
	answers,
	cases,
	words,
	now: NOW,
	waited,
	judged,
	exchanges,
};
writeFileSync(
	`${TESTDATA}/services-errors.json`,
	`${JSON.stringify(golden)}\n`,
);
console.log(
	`${cases.length} failures with ${answers.length} answers, ${waited.length} waits, ${judged.length} bodies, ${exchanges.length} exchanges`,
);
// The packages open a Redis client on import, which would keep the process alive.
process.exit(0);
