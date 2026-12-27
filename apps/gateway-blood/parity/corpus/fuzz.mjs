// Cases of the other files, changed at random: FUZZ_COUNT says how many (none by default), FUZZ_SEED which, and FUZZ_ONLY=7,12 picks
// some of them. A seed means the same cases as long as the other files stay the same. Imported last, because it reads what they added.
import {
	brotliCompressSync,
	deflateSync,
	gzipSync,
	zstdCompressSync,
} from "node:zlib";

import { cases } from "../lib/cases.mjs";
import { failInside, speak, TOOL_CALLS } from "../lib/formats.mjs";
import { judge } from "../lib/judges.mjs";
import { change, dice, mutated, textOf, treeOf } from "../lib/mutate.mjs";
import {
	FORM_FIELDS,
	QUERIES,
	REQUEST_HEADERS,
	REQUESTS,
	STRINGS,
} from "../lib/vocabulary.mjs";

const COUNT = Number(process.env.FUZZ_COUNT ?? 0);
const SEED = process.env.FUZZ_SEED ?? "1";
const ONLY = process.env.FUZZ_ONLY?.split(",").map(Number);

/** How often each endpoint is taken. Chats have most cases, but not most of the ways to go wrong. */
const SHARES = {
	chat: 28,
	messages: 12,
	responses: 12,
	"language-model": 5,
	"images/generations": 6,
	"images/edits": 5,
	videos: 6,
	decisions: 5,
	systemone: 3,
	embeddings: 4,
	"audio/speech": 5,
	"audio/transcriptions": 4,
	rerank: 3,
	ocr: 3,
	search: 3,
	moderations: 3,
	mcp: 2,
	other: 6,
};
const TALKS = new Set(["chat", "messages", "responses", "language-model"]);
/** Groups about a process that is restarted, a service that is down or time that passes: slow, and not about the request. */
const NOT_THESE = /^(?:outages|startup|realtime|unverified|found)\//;
const REFUSED =
	/refus|keyoff|denied|\/nope|no-key|\/bad|stops|blocks|reached|^gates|expired|disabled/;

function kindOf(path) {
	const [plain] = path.split("?");
	if (plain === "/v1/chat/completions") {
		return "chat";
	}
	if (plain === "/v4/ai/language-model") {
		return "language-model";
	}
	const name = plain.replace(/^\/v1\//, "").replace(/^\//, "");
	return name in SHARES ? name : "other";
}

/** What a case writes, taken apart. */
function requestOf({ steps }) {
	const bytes = steps[0].write;
	const end = bytes.indexOf("\r\n\r\n");
	const [first, ...lines] = bytes
		.subarray(0, end)
		.toString("latin1")
		.split("\r\n");
	const [method, path, version] = first.split(" ");
	return {
		method,
		path,
		version,
		headers: lines.map((line) => [
			line.slice(0, line.indexOf(":")),
			line.slice(line.indexOf(":") + 1).trim(),
		]),
		body: bytes.subarray(end + 4),
	};
}

const headerOf = ({ headers }, name) =>
	headers.find(([one]) => one.toLowerCase() === name)?.[1];

function write({ method, path, version, headers, body }) {
	const list = headers.filter(
		([name]) => name.toLowerCase() !== "content-length",
	);
	if (body.length > 0 || method === "POST") {
		list.push(["Content-Length", String(body.length)]);
	}
	const head = [
		`${method} ${path} ${version}`,
		...list.map(([name, value]) => `${name}: ${value}`),
	].join("\r\n");
	return Buffer.concat([Buffer.from(`${head}\r\n\r\n`, "latin1"), body]);
}

const suits = ({
	name,
	steps,
	slow,
	poisons,
	fresh,
	refuseUpstream,
	hangUpAfter,
}) =>
	!slow &&
	!poisons &&
	!fresh &&
	!refuseUpstream &&
	!hangUpAfter &&
	!NOT_THESE.test(name) &&
	steps?.length === 2 &&
	steps[1].expect === 1 &&
	Buffer.isBuffer(steps[0].write) &&
	steps[0].write.length < 300_000 &&
	/^[A-Z]+ \/[^ ]* HTTP\/1\.1\r\n/.test(
		steps[0].write.subarray(0, 2000).toString("latin1"),
	) &&
	!/\r\ntransfer-encoding:|\r\nexpect:/i.test(
		steps[0].write.subarray(0, 4000).toString("latin1"),
	);

/** By endpoint and then by group, so that a group with thousands of cases is no likelier than one with ten. */
function shelve(list) {
	const shelves = {};
	for (const one of list) {
		const [, path] = one.steps[0].write
			.subarray(0, 2000)
			.toString("latin1")
			.split(" ", 2);
		const groups = (shelves[kindOf(path)] ??= new Map());
		const group = one.name.split("/")[0];
		groups.set(group, [...(groups.get(group) ?? []), one]);
	}
	return Object.fromEntries(
		Object.entries(shelves).map(([kind, groups]) => [
			kind,
			[...groups.values()],
		]),
	);
}

const parsed = (body) => {
	try {
		return treeOf(JSON.parse(body.toString("utf8")));
	} catch {
		return undefined;
	}
};

// Requests ----------------------------------------------------------------------------------------

function changeForm(random, request, said) {
	const boundary = /boundary="?([^";]+)"?/i.exec(
		headerOf(request, "content-type"),
	)?.[1];
	if (!boundary) {
		return;
	}
	const mark = `--${boundary}`;
	let parts = request.body.toString("latin1").split(mark).slice(1, -1);
	const nameOf = (part) => /name="([^"]*)"/.exec(part)?.[1];
	const field = (name, value) =>
		`\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${Buffer.from(value).toString("latin1")}\r\n`;
	const index = random.below(parts.length);
	random.weigh([
		[
			8,
			() => {
				const name = random.pick(Object.keys(FORM_FIELDS));
				const value = random.pick(FORM_FIELDS[name]);
				if (random.chance(0.7)) {
					parts = parts.filter((part) => nameOf(part) !== name);
				}
				parts.splice(random.below(parts.length + 1), 0, field(name, value));
				said(`${name} = ${value.slice(0, 80)}`);
			},
		],
		[
			1,
			() => {
				said(`${nameOf(parts[index])} left out`);
				parts.splice(index, 1);
			},
		],
		[
			1.5,
			() => {
				said(`${nameOf(parts[index])} doubled`);
				parts.splice(random.below(parts.length + 1), 0, parts[index]);
			},
		],
		[
			1.5,
			() => {
				const type = random.pick([
					"image/png",
					"image/jpeg",
					"audio/mpeg",
					"audio/wav",
					"video/mp4",
					"text/plain",
					"application/octet-stream",
					"",
					"IMAGE/PNG; a=b",
				]);
				parts[index] = /\r\nContent-Type:/i.test(parts[index])
					? parts[index].replace(
							/\r\nContent-Type:[^\r]*/i,
							`\r\nContent-Type: ${type}`,
						)
					: parts[index].replace(
							"\r\n\r\n",
							`\r\nContent-Type: ${type}\r\n\r\n`,
						);
				said(`${nameOf(parts[index])} is ${type}`);
			},
		],
		[
			1.5,
			() => {
				const file = random.pick([
					"a.mp3",
					"a",
					"",
					"é.png",
					"a.PDF",
					"quo%22te.wav",
					"../a.webm",
					"a.b.m4a",
				]);
				parts[index] = parts[index].replace(
					/filename="[^"]*"/,
					`filename="${Buffer.from(file).toString("latin1")}"`,
				);
				said(`${nameOf(parts[index])} named ${file}`);
			},
		],
		[
			1,
			() => {
				const name = random.pick([
					"file[]",
					"image[]",
					"images",
					"FILE",
					"model ",
					"",
					"input",
				]);
				said(`${nameOf(parts[index])} renamed ${name}`);
				parts[index] = parts[index].replace(/name="[^"]*"/, `name="${name}"`);
			},
		],
		[
			0.5,
			() => {
				parts[index] = parts[index].replace(/\r\n\r\n[^]*$/, "\r\n\r\n\r\n");
				said(`${nameOf(parts[index])} empty`);
			},
		],
	])();
	request.body = Buffer.from(
		`${parts.map((part) => mark + part).join("")}${mark}--\r\n`,
		"latin1",
	);
}

const PACKED = {
	gzip: gzipSync,
	br: brotliCompressSync,
	deflate: deflateSync,
	zstd: zstdCompressSync,
};

function changeHead(random, request, said) {
	random.weigh([
		[
			6,
			() => {
				const [name, value] = random.pick(REQUEST_HEADERS);
				const at = request.headers.findIndex(
					([one]) => one.toLowerCase() === name,
				);
				if (at >= 0 && random.chance(0.8)) {
					request.headers[at] = [request.headers[at][0], value];
				} else {
					request.headers.push([name, value]);
				}
				said(`${name}: ${value.slice(0, 60)}`);
			},
		],
		[
			1,
			() => {
				const [name, value] = random.pick(request.headers);
				if (name.toLowerCase() !== "host") {
					request.headers.push([name, random.chance(0.5) ? value : "other"]);
					said(`${name} doubled`);
				}
			},
		],
		[
			0.7,
			() => {
				const at = random.below(request.headers.length);
				if (request.headers[at][0].toLowerCase() !== "host") {
					said(`${request.headers[at][0]} left out`);
					request.headers.splice(at, 1);
				}
			},
		],
		[
			0.3,
			() => {
				request.headers = request.headers.map(([name, value]) =>
					name === "Authorization"
						? [
								random.pick(["x-api-key", "authorization", "X-Goog-Api-Key"]),
								value.replace("Bearer ", ""),
							]
						: [name, value],
				);
				said("key in another header");
			},
		],
		[
			2,
			() => {
				const query = random.pick(QUERIES);
				request.path += (request.path.includes("?") ? "&" : "?") + query;
				said(`?${query}`);
			},
		],
		[
			0.6,
			() => {
				const at = random.below(request.path.length);
				const char = request.path[at];
				request.path = random.pick([
					() =>
						`${request.path.slice(0, at)}%${request.path.charCodeAt(at).toString(16)}${request.path.slice(at + 1)}`,
					() => `${request.path}/`,
					() => request.path.replace("/v1/", "//v1/"),
					() => request.path.replace("/v1/", "/v1/./"),
					() =>
						`${request.path.slice(0, at)}${char.toUpperCase()}${request.path.slice(at + 1)}`,
					() => `${request.path}#part`,
				])();
				said(`path ${request.path}`);
			},
		],
		[
			1,
			() => {
				const packing = random.pick(Object.keys(PACKED));
				if (request.body.length > 0 && !headerOf(request, "content-encoding")) {
					request.body = PACKED[packing](request.body);
					request.headers.push(["content-encoding", packing]);
					said(packing);
				}
			},
		],
	])();
}

/** How the text of a body is written, not what it says. */
function rewrite(random, text) {
	return random.pick([
		() => text.replace(/,/g, " ,\n\t"),
		() =>
			text.replace(
				/"([a-z])/g,
				(_, char) => `"\\u00${char.charCodeAt(0).toString(16)}`,
			),
		() => text.split("/").join("\\/"),
		() => `\n ${text}\r\n`,
		() => `\u{feff}${text}`,
		() => `${text}x`,
		() => text.slice(0, -1),
		() => text.replace(/ /, "\t"),
		() => text.replace(/([a-z]) /, "$1\u{fffd} "),
	])();
}

// Answers -----------------------------------------------------------------------------------------

/** What a model may say, in the format of whoever is asked. */
function utterance(random, heard) {
	const text = random.pick([
		undefined,
		[],
		["Hello."],
		["a", "", "b"],
		['{"city":', '"Paris"}'],
		["```json\n", '{"a":1}', "\n```"],
		["é", "☀️", "\u{1f600}"],
		["  ", "\n\n", "late"],
	]);
	const turn = {
		...(text && { text }),
		reasoning: random.pick([[], [], ["Hm. "], ["Let me ", "think."]]),
		tools: random.pick([[], [], [], [TOOL_CALLS[0]], TOOL_CALLS]),
		finish: random.pick([
			undefined,
			undefined,
			undefined,
			"stop",
			"length",
			"filter",
			"tools",
		]),
		// What came from the cache is part of the input.
		usage: random.pick([
			{},
			{},
			{ output: 0, reasoning: 0 },
			{ cacheRead: 0, cacheWrite: 0 },
			{ input: 50000 },
			{ input: 9000, cacheRead: 5000 },
			{ reasoning: 90 },
			{ tier: "flex" },
		]),
	};
	heard(`says ${JSON.stringify(turn)}`);
	return speak(turn, random.chance(0.2) ? { size: 1 + random.below(60) } : {});
}

function answerOf(random, { upstream }, kind, seed, said) {
	let answer = upstream;
	if (!Array.isArray(upstream) && TALKS.has(kind) && random.chance(0.35)) {
		const spoken = random.chance(0.05)
			? failInside(random.pick([400, 429, 500]))
			: utterance(random, said);
		answer = (call) => (judge(call) ?? spoken)(call);
	}
	if (random.chance(0.35)) {
		return answer;
	}
	return Array.isArray(answer)
		? answer.map((each, index) =>
				random.chance(0.6) ? mutated(each, `${seed}/${index}`, said) : each,
			)
		: mutated(answer, seed, said);
}

// Features together -------------------------------------------------------------------------------

const SEARCHES = {
	chat: { type: "web_search" },
	messages: { type: "web_search_20250305", name: "web_search" },
	responses: { type: "web_search" },
	"language-model": {
		type: "provider",
		id: "openai.web_search",
		name: "web_search",
		args: {},
	},
};

/** The models that chats of an environment ask for, so that one its gateways have keys for takes the place of another. */
const modelsOf = (() => {
	const known = new Map();
	return (env) => {
		if (!known.has(env)) {
			const chats = cases.filter(
				(one) =>
					one.env === env &&
					/^(?:route|tools|format|search|graph|custom|shared|mix)\//.test(
						one.name,
					) &&
					suits(one),
			);
			known.set(env, [
				...new Set(
					chats
						.map(
							(one) =>
								/"model":("[^"]+")/.exec(
									one.steps[0].write.toString("latin1"),
								)?.[1],
						)
						.filter(Boolean),
				),
			]);
		}
		return known.get(env);
	};
})();

/** What the features that are used together need: a search beside other options, a history of tools, pictures and thoughts for a model of another family. */
function combine(random, tree, kind, env, said) {
	const { values, entries } = REQUESTS[kind];
	const put = (key, node) => {
		const known = tree.fields.find(([name]) => name === `"${key}"`);
		if (known) {
			known[1] = node;
		} else {
			tree.fields.push([`"${key}"`, node]);
		}
		said(`${key} := ${textOf(node).slice(0, 160)}`);
	};
	if (
		kind !== "language-model" &&
		random.chance(kind === "chat" ? 0.1 : 0.35) &&
		modelsOf(env).length > 0
	) {
		put("model", { raw: random.pick(modelsOf(env)) });
	}
	const list = {
		chat: "messages",
		messages: "messages",
		responses: "input",
		"language-model": "prompt",
	}[kind];
	if (random.chance(kind === "chat" ? 0.15 : 0.35)) {
		const said = Array.from({ length: 1 + random.below(4) }, () =>
			random.pick(entries[list]),
		);
		const question =
			kind === "language-model"
				? { role: "user", content: [{ type: "text", text: "And now?" }] }
				: {
						role: "user",
						content: random.chance(0.3)
							? entries.content.slice(0, 3)
							: "And now?",
					};
		put(list, treeOf([...said, question]));
	}
	if (random.chance(0.15)) {
		put(
			"tools",
			treeOf([
				SEARCHES[kind],
				...(random.chance(0.5) ? [random.pick(entries.tools)] : []),
			]),
		);
		for (let left = 1 + random.below(3); left > 0; left--) {
			const key = random.pick(
				Object.keys(values).filter((name) => name !== "tools" && name !== list),
			);
			put(key, treeOf(random.pick(values[key])));
		}
	}
}

// -------------------------------------------------------------------------------------------------

function fuzz(index, shelves) {
	const seed = `${SEED}/${index}`;
	const random = dice(seed);
	const kinds = Object.keys(shelves);
	const kind = random.weigh(kinds.map((one) => [SHARES[one], one]));
	const from = () => random.pick(random.pick(shelves[kind]));
	let base = from();
	// What is refused for another reason hides what was changed.
	for (
		let left = 4;
		left > 0 &&
		(base.expect >= 400 ||
			REFUSED.test(base.name) ||
			(base.name.startsWith("safety/") && random.chance(0.6)));
		left--
	) {
		base = from();
	}
	const mutations = [];
	const said = (what) => {
		// Both gateways hear the same answer, in more than one state of the caches.
		if (!mutations.includes(what)) {
			mutations.push(what);
		}
	};
	const request = requestOf(base);
	const tree = request.body.length > 0 && parsed(request.body);
	if (tree) {
		const { values, entries } = REQUESTS[kind] ?? REQUESTS.other;
		for (
			let left = random.weigh([
				[2, 0],
				[6, 1],
				[4, 2],
				[2, 3],
				[0.7, 6],
			]);
			left > 0;
			left--
		) {
			said(
				change(random, tree, {
					values,
					entries,
					retypes: 1.5,
					donor: parsed(requestOf(from()).body),
					// Without its model a request goes nowhere, and most of what is wrong with a model is an error 400.
					prefer: (path) =>
						path === "model"
							? 0.1
							: /^messages\.#\.(?:role|content)$/.test(path)
								? 0.6
								: 1,
				}),
			);
		}
		let text = textOf(tree);
		if (random.chance(0.04)) {
			text = rewrite(random, text);
			said("written differently");
		}
		request.body = Buffer.from(text);
	} else if (/multipart/i.test(headerOf(request, "content-type") ?? "")) {
		for (
			let left = random.weigh([
				[1, 0],
				[5, 1],
				[4, 2],
				[1, 4],
			]);
			left > 0;
			left--
		) {
			changeForm(random, request, said);
		}
	}
	for (
		let left = tree
			? random.weigh([
					[14, 0],
					[4, 1],
					[1, 3],
				])
			: random.weigh([
					[1, 0],
					[4, 1],
					[2, 2],
				]);
		left > 0;
		left--
	) {
		changeHead(random, request, said);
	}
	const bytes = write(request);
	const { expect: _, ...rest } = base;
	return {
		...rest,
		name: `fuzz/${seed}/${base.name}`,
		// What is accepted of a case is accepted of its variants.
		like: base.name,
		steps: [{ write: bytes }, { expect: 1 }],
		upstream: answerOf(random, base, kind, seed, said),
		coldOnly: base.coldOnly || random.chance(0.8),
		mutations,
	};
}

if (COUNT > 0) {
	const shelves = shelve(cases.filter(suits));
	const wanted = ONLY ?? Array.from({ length: COUNT }, (_, index) => index);
	cases.push(...wanted.map((index) => fuzz(index, shelves)));
}
