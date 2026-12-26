// Changes requests and answers by a seed. JSON is changed as a tree of raw texts, because a doubled key, `1e400` or half a
// surrogate does not survive JSON.parse. The same seed makes the same change, on both sides.
import {
	brotliCompressSync,
	deflateSync,
	gzipSync,
	zstdCompressSync,
} from "node:zlib";

import { cut } from "./answers.mjs";
import { awsMessage } from "./formats.mjs";
import { sleep } from "./stack.mjs";
import {
	ANSWER_HEADERS,
	ANSWER_VALUES,
	ERRORS,
	NUMBERS,
	STATUSES,
	STRINGS,
	COUNTS,
} from "./vocabulary.mjs";

/** A generator of numbers from 0 to 1, always the same for the same text. */
export function dice(text) {
	let state = 2166136261;
	for (const char of text) {
		state = Math.imul(state ^ char.codePointAt(0), 16777619);
	}
	const next = () => {
		state = (state + 0x6d2b79f5) | 0;
		let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
		mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
		return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
	};
	const below = (count) => Math.floor(next() * count);
	return {
		next,
		below,
		pick: (list) => list[below(list.length)],
		chance: (share) => next() < share,
		/** One of [weight, value] pairs. */
		weigh(pairs) {
			let left = next() * pairs.reduce((sum, [weight]) => sum + weight, 0);
			return (pairs.find(([weight]) => (left -= weight) < 0) ??
				pairs.at(-1))[1];
		},
	};
}

// The tree ----------------------------------------------------------------------------------------

const raw = (text) => ({ raw: text });

export function treeOf(value) {
	if (Array.isArray(value)) {
		return { items: value.map(treeOf) };
	}
	if (value !== null && typeof value === "object") {
		return {
			fields: Object.entries(value).map(([key, one]) => [
				JSON.stringify(key),
				treeOf(one),
			]),
		};
	}
	return raw(JSON.stringify(value));
}

export function textOf(tree) {
	if (tree.items) {
		return `[${tree.items.map(textOf).join(",")}]`;
	}
	return tree.fields
		? `{${tree.fields.map(([key, value]) => `${key}:${textOf(value)}`).join(",")}}`
		: tree.raw;
}

const copy = (tree) =>
	tree.items
		? { items: tree.items.map(copy) }
		: tree.fields
			? { fields: tree.fields.map(([key, value]) => [key, copy(value)]) }
			: { ...tree };

/** Every value below the root: where it is, and a setter, a remover and its neighbours. */
function placesOf(tree, path = [], found = []) {
	const list = tree.items ?? tree.fields ?? [];
	list.forEach((entry, index) => {
		const isField = Boolean(tree.fields);
		const key = isField ? entry[0].slice(1, -1) : index;
		const node = isField ? entry[1] : entry;
		const place = {
			key,
			node,
			list,
			index,
			isField,
			path: [...path, key],
			set: (value) => (isField ? (entry[1] = value) : (list[index] = value)),
		};
		found.push(place);
		placesOf(node, place.path, found);
	});
	return found;
}

/** A place, each kind of path as likely as another, so that long lists do not take all the changes. */
function choose(random, places, prefer) {
	const kinds = new Map();
	for (const place of places) {
		const kind = place.path
			.map((key) => (typeof key === "number" ? "#" : key))
			.join(".");
		kinds.set(kind, [...(kinds.get(kind) ?? []), place]);
	}
	const list = [...kinds].map(([kind, some]) => [prefer(kind), some]);
	return random.pick(random.weigh(list));
}

const kindOf = ({ raw: text, items, fields }) =>
	items
		? "list"
		: fields
			? "object"
			: text[0] === '"'
				? "text"
				: /^[tf]/.test(text)
					? "flag"
					: text === "null"
						? "null"
						: "number";

const nest = (depth) => raw(`${"[".repeat(depth)}${"]".repeat(depth)}`);

/** A value of the same type as before. */
function alike(random, node, numbers = NUMBERS) {
	switch (kindOf(node)) {
		case "number":
			return raw(random.pick(numbers));
		case "flag":
			return raw(node.raw === "true" ? "false" : "true");
		case "text": {
			const inner = node.raw.slice(1, -1);
			return random.weigh([
				[6, () => raw(random.pick(STRINGS))],
				[
					1,
					() =>
						raw(
							`"${inner
								.toUpperCase()
								.replace(/\\U/g, "\\u")
								.replace(/\\([NRTBF])/g, (_, c) => `\\${c.toLowerCase()}`)}"`,
						),
				],
				[1, () => raw(`" ${inner}"`)],
				[1, () => raw(`"${inner} "`)],
				[1, () => raw(`"${inner}${inner}"`)],
				[
					1,
					() =>
						raw(
							/^\w/.test(inner)
								? `"\\u00${inner.charCodeAt(0).toString(16)}${inner.slice(1)}"`
								: node.raw,
						),
				],
			])();
		}
		case "list":
			return { items: node.items.slice(random.below(node.items.length + 1)) };
		case "object":
			return { fields: node.fields.filter(() => random.chance(0.6)) };
		default:
			return raw(random.pick(["0", '""', "false", "[]", "{}"]));
	}
}

const other = (random, node) =>
	random.pick([
		() => raw("null"),
		() => raw(random.pick(NUMBERS)),
		() => raw(random.pick(STRINGS)),
		() => raw(random.pick(["true", "false"])),
		() => ({ items: [] }),
		() => ({ fields: [] }),
		() => ({ items: [copy(node)] }),
		() => ({
			fields: [
				['"type"', raw('"text"')],
				['"text"', copy(node)],
			],
		}),
		() => raw(JSON.stringify(textOf(node))),
		() => nest(random.pick([3, 40, 300])),
	])();

const ODD_KEYS = [
	"__proto__",
	"constructor",
	"toString",
	"length",
	"0",
	"10",
	"2",
	"",
	" ",
	"\\u0000",
	"é",
	"a.b",
	"hasOwnProperty",
];

/**
 * One change of a tree. `values` has things to put under a key of the root, `entries` things to add to a list of that name,
 * `donor` is another tree of the same kind, `prefer` says how much a path is worth.
 */
export function change(
	random,
	tree,
	{
		values = {},
		entries = {},
		donor,
		prefer = () => 1,
		isCount = () => false,
		retypes = 3,
	} = {},
) {
	const places = placesOf(tree);
	const put = (key, node) => {
		const quoted = JSON.stringify(key);
		const known = tree.fields.find(([name]) => name === quoted);
		if (known) {
			known[1] = node;
		} else {
			tree.fields.push([quoted, node]);
		}
		return `${key} = ${textOf(node).slice(0, 120)}`;
	};
	const at = () => choose(random, places, prefer);
	const saying = (place, what) => `${place.path.join(".")} ${what}`;
	const names = Object.keys(values);
	const grafts =
		donor?.fields?.filter(
			([key]) => key !== '"model"' && key !== '"messages"',
		) ?? [];
	const lists = places.filter(({ node, key }) => node.items && entries[key]);
	const ways = [
		[
			tree.fields && names.length ? 6 : 0,
			() => {
				const key = random.pick(names);
				return put(key, treeOf(random.pick(values[key])));
			},
		],
		[
			tree.fields && grafts.length ? 4 : 0,
			() => {
				const [key, node] = random.pick(grafts);
				return put(JSON.parse(key), copy(node));
			},
		],
		[
			donor && places.length ? 2 : 0,
			() => {
				const place = at();
				const same = placesOf(donor).filter(
					({ key }) => key === place.key && key !== "model",
				);
				if (same.length === 0) {
					place.set(alike(random, place.node));
					return saying(place, "alike");
				}
				place.set(copy(random.pick(same).node));
				return saying(place, "from another");
			},
		],
		[
			lists.length ? 5 : 0,
			() => {
				const { node, key, path } = random.pick(lists);
				const entry = treeOf(random.pick(entries[key]));
				node.items.splice(random.below(node.items.length + 1), 0, entry);
				return `${path.join(".")} + ${textOf(entry).slice(0, 120)}`;
			},
		],
		[
			places.length ? 5 : 0,
			() => {
				const place = at();
				const node = alike(
					random,
					place.node,
					isCount(place.path) ? COUNTS : NUMBERS,
				);
				place.set(node);
				return saying(place, `= ${textOf(node).slice(0, 80)}`);
			},
		],
		[
			places.length ? retypes : 0,
			() => {
				const place = at();
				const node = isCount(place.path)
					? raw("null")
					: other(random, place.node);
				place.set(node);
				return saying(place, `is ${textOf(node).slice(0, 80)}`);
			},
		],
		[
			places.length ? 2 : 0,
			() => {
				const place = at();
				place.list.splice(place.index, 1);
				return saying(place, "left out");
			},
		],
		[
			places.length ? 1.5 : 0,
			() => {
				const place = at();
				place.set(raw("null"));
				return saying(place, "null");
			},
		],
		[
			places.length ? 2 : 0,
			() => {
				const place = at();
				const again = place.isField
					? [
							place.list[place.index][0],
							random.chance(0.5) || isCount(place.path)
								? copy(place.node)
								: other(random, place.node),
						]
					: copy(place.node);
				place.list.splice(random.below(place.list.length + 1), 0, again);
				return saying(place, "doubled");
			},
		],
		[
			places.length ? 1 : 0,
			() => {
				const place = at();
				const one = place.list[place.index];
				const to = random.below(place.list.length);
				place.list.splice(place.index, 1);
				place.list.splice(to, 0, one);
				return saying(place, `moved to ${to}`);
			},
		],
		[
			places.length ? 1 : 0,
			() => {
				const { list, isField, path } = at();
				if (!isField) {
					list.push(raw(random.pick(STRINGS)));
					return `${path.slice(0, -1).join(".")} + text`;
				}
				const key = random.pick(ODD_KEYS);
				list.splice(random.below(list.length + 1), 0, [
					`"${key}"`,
					random.chance(0.5)
						? raw(random.pick(STRINGS))
						: { fields: [['"a"', raw("1")]] },
				]);
				return `${path.slice(0, -1).join(".")} + key ${key}`;
			},
		],
		[
			places.length ? 0.7 : 0,
			() => {
				const place = at();
				if (!place.isField) {
					place.set(alike(random, place.node));
					return saying(place, "alike");
				}
				const entry = place.list[place.index];
				const name = entry[0].slice(1, -1);
				entry[0] = `"${random.pick([name.toUpperCase(), `${name} `, `${name}s`, name.replace(/_([a-z])/g, (_, c) => c.toUpperCase()), `\\u00${(name.charCodeAt(0) || 97).toString(16).padStart(2, "0").slice(-2)}${name.slice(1)}`])}"`;
				return saying(place, `renamed ${entry[0]}`);
			},
		],
	];
	return random.weigh(ways.filter(([weight]) => weight > 0))();
}

// Answers of the provider -------------------------------------------------------------------------

/** Takes what a scripted answer writes, so that it can be changed before the gateway gets it. */
class Taken {
	constructor(real, done) {
		this.real = real;
		this.done = done;
		this.status = 200;
		this.headers = {};
		this.parts = [];
		this.socket = { destroy: () => this.finish(true) };
	}
	get destroyed() {
		return this.real.destroyed;
	}
	writeHead(status, headers = {}) {
		this.status = status;
		for (const [name, value] of Object.entries(headers)) {
			this.headers[name.toLowerCase()] = value;
		}
		return this;
	}
	setHeader(name, value) {
		this.headers[name.toLowerCase()] = value;
	}
	on() {}
	write(bytes, then) {
		this.parts.push(Buffer.from(bytes));
		if (typeof then === "function") {
			setImmediate(then);
		}
		return true;
	}
	end(bytes) {
		if (bytes !== undefined) {
			this.parts.push(Buffer.from(bytes));
		}
		this.finish(false);
	}
	finish(wasCut) {
		if (!this.isDone) {
			this.isDone = true;
			this.done({
				status: this.status,
				headers: this.headers,
				body: Buffer.concat(this.parts),
				wasCut,
			});
		}
	}
}

/** What decides what a turn cost and how it ended is changed more often than the rest. */
const TELLING =
	/usage|token|finish|stop|reason|status|index|cost|content|text|delta|arguments|\bid$|type$|error|data|choices|billed|units/i;
const preferTelling = (path) => (TELLING.test(path) ? 4 : 1);
/** What README.md says of fractions, negative numbers and texts that count tokens need not be found again. */
const isCount = (path) =>
	path.some((key) => /usage|token|count|cost|billed|units/i.test(key));

function changeJson(random, text, said) {
	let tree;
	try {
		tree = treeOf(JSON.parse(text));
	} catch {
		return text;
	}
	for (
		let left = random.weigh([
			[5, 1],
			[3, 2],
			[1, 4],
		]);
		left > 0;
		left--
	) {
		said(
			change(random, tree, {
				values: ANSWER_VALUES,
				prefer: preferTelling,
				isCount,
				retypes: 0.5,
			}),
		);
	}
	return textOf(tree);
}

function changeEvents(random, text, said) {
	let events = text.split(/\r?\n\r?\n/).filter(Boolean);
	const isData = (event) => /^data: ?[{[]/m.test(event);
	const withData = () => {
		const list = events
			.map((event, index) => [event, index])
			.filter(([event]) => isData(event));
		return list.length
			? random.pick(random.chance(0.4) ? list.slice(-3) : list)
			: undefined;
	};
	for (
		let left = random.weigh([
			[5, 1],
			[3, 2],
			[1, 5],
		]);
		left > 0;
		left--
	) {
		random.weigh([
			[
				8,
				() => {
					const [event, index] = withData() ?? [];
					if (event) {
						events[index] = event.replace(
							/^(data: ?)(.*)$/m,
							(_, name, json) =>
								name +
								changeJson(random, json, (what) =>
									said(`event ${index}: ${what}`),
								),
						);
					}
				},
			],
			[
				1.5,
				() => {
					const index = random.below(events.length);
					events.splice(random.below(events.length + 1), 0, events[index]);
					said(`event ${index} doubled`);
				},
			],
			[
				1.5,
				() => {
					const index = random.below(events.length);
					events.splice(index, 1);
					said(`event ${index} left out`);
				},
			],
			[
				1,
				() => {
					const index = random.below(events.length);
					const [one] = events.splice(index, 1);
					const to = random.below(events.length + 1);
					events.splice(to, 0, one ?? "");
					said(`event ${index} moved to ${to}`);
				},
			],
			[
				1,
				() => {
					events = events.slice(0, random.below(events.length + 1));
					said(`ends after ${events.length} events`);
				},
			],
			[
				1.5,
				() => {
					const extra = random.pick([
						": ping",
						":",
						"event: ping\ndata: {}",
						"event: ping",
						"data:",
						"data: ",
						"data: {}",
						"data: null",
						"data: []",
						"data: 1",
						'data: "text"',
						"data: {bad json",
						"id: 7\nretry: 10",
						"data: [DONE]",
						"nonsense",
						"data",
						"\u{feff}data: {}",
						...ERRORS.map(
							(error) =>
								`data: ${typeof error === "string" ? error.replace(/\n/g, " ") : JSON.stringify(error)}`,
						),
						'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
					]);
					const to = random.below(events.length + 1);
					events.splice(to, 0, extra);
					said(`+ ${extra.slice(0, 90)} at ${to}`);
				},
			],
			[
				1,
				() => {
					const [event, index] = withData() ?? [];
					if (event) {
						events[index] = random.pick([
							() => event.replace(/^data: /m, "data:"),
							() => event.replace(/^data: /m, "data:  "),
							() => event.replace(/^data: (.*?),"/m, 'data: $1,\ndata: "'),
							() => event.replace(/^data: /m, "id: 1\ndata: "),
							() => event.replace(/^event: .*\n/m, ""),
							() => event.replace(/^data: (.*)$/m, "data: $1\n: said"),
							() => event.replace(/^data: (.*)$/m, "data: $1 "),
							() => event.replace(/^data: (.*)$/m, "DATA: $1"),
							() => ` ${event}`,
						])();
						said(
							`event ${index} written ${JSON.stringify(events[index].slice(0, 60))}`,
						);
					}
				},
			],
		])();
	}
	// README.md says that nothing is read behind the end.
	const last = events.indexOf("data: [DONE]");
	events = last < 0 ? events : events.slice(0, last + 1);
	const [line, how] = random.weigh([
		[8, ["\n", ""]],
		[1.5, ["\r\n", "CRLF"]],
		[0.3, ["\r", "CR"]],
	]);
	const end = random.weigh([
		[8, line + line],
		[1, line],
		[1, ""],
	]);
	if (how) {
		said(how);
	}
	if (end.length < 2) {
		said("no empty line at the end");
	}
	return (
		events.map((event) => event.replace(/\n/g, line)).join(line + line) +
		(events.length ? end : "")
	);
}

function changeFrames(random, bytes, said) {
	const frames = [];
	for (let at = 0; at + 16 <= bytes.length; at += bytes.readUInt32BE(at)) {
		const [length, heads] = [
			bytes.readUInt32BE(at),
			bytes.readUInt32BE(at + 4),
		];
		const headers = {};
		for (let from = at + 12; from < at + 12 + heads;) {
			const name = bytes.subarray(from + 1, from + 1 + bytes[from]).toString();
			from += 1 + bytes[from] + 1;
			const size = bytes.readUInt16BE(from);
			headers[name] = bytes.subarray(from + 2, from + 2 + size).toString();
			from += 2 + size;
		}
		frames.push({
			headers,
			body: bytes.subarray(at + 12 + heads, at + length - 4).toString(),
		});
	}
	for (
		let left = random.weigh([
			[5, 1],
			[3, 2],
		]);
		left > 0 && frames.length;
		left--
	) {
		const index = random.chance(0.4)
			? Math.max(0, frames.length - 1 - random.below(3))
			: random.below(frames.length);
		random.weigh([
			[
				8,
				() =>
					(frames[index].body = changeJson(random, frames[index].body, (what) =>
						said(`event ${index}: ${what}`),
					)),
			],
			[
				1,
				() => {
					frames.splice(index, 1);
					said(`event ${index} left out`);
				},
			],
			[
				1,
				() => {
					frames.splice(index, 0, { ...frames[index] });
					said(`event ${index} doubled`);
				},
			],
			[
				1,
				() => {
					frames.length = index;
					said(`ends after ${index} events`);
				},
			],
			[
				1,
				() => {
					const type = random.pick([
						"throttlingException",
						"internalServerException",
						"validationException",
						"modelStreamErrorException",
						"somethingNew",
					]);
					frames.splice(index, 0, {
						headers: {
							":exception-type": type,
							":content-type": "application/json",
							":message-type": "exception",
						},
						body: '{"message":"Scripted"}',
					});
					said(`${type} at ${index}`);
				},
			],
		])();
	}
	return Buffer.concat(
		frames.map(({ headers, body }) => awsMessage(headers, Buffer.from(body))),
	);
}

const PACKED = {
	gzip: gzipSync,
	br: brotliCompressSync,
	deflate: deflateSync,
	zstd: zstdCompressSync,
};

function changed(random, answer, said) {
	let { status, headers, body, wasCut } = answer;
	headers = { ...headers };
	const type = String(headers["content-type"] ?? "");
	random.weigh([
		[
			10,
			() => {
				if (type.includes("event-stream") && !type.includes("amazon")) {
					body = Buffer.from(changeEvents(random, body.toString("utf8"), said));
				} else if (type.includes("amazon")) {
					body = changeFrames(random, body, said);
				} else if (type.includes("json")) {
					body = Buffer.from(changeJson(random, body.toString("utf8"), said));
				} else {
					body = random.pick([
						Buffer.alloc(0),
						body.subarray(0, body.length >> 1),
						Buffer.concat([body, body]),
					]);
					said(`${body.length} bytes`);
				}
			},
		],
		[
			2,
			() => {
				status = random.pick(STATUSES);
				const error = random.pick(ERRORS);
				body = Buffer.from(
					typeof error === "string" ? error : JSON.stringify(error),
				);
				headers["content-type"] =
					typeof error === "string"
						? random.pick(["text/plain", "text/html", "application/json"])
						: "application/json";
				said(`status ${status} ${body.toString("utf8").slice(0, 120)}`);
			},
		],
		[
			0.7,
			() => {
				status = random.pick(STATUSES);
				said(`status ${status} with the same body`);
			},
		],
		[
			0.6,
			() => {
				body = Buffer.from(
					random.pick([
						"",
						" ",
						"null",
						"[]",
						"{}",
						"1",
						'"text"',
						"{",
						"<html></html>",
						"\u{feff}{}",
					]),
				);
				said(`body ${JSON.stringify(body.toString("utf8"))}`);
			},
		],
		[
			0.8,
			() => {
				body = body.subarray(0, random.below(body.length + 1));
				wasCut = random.chance(0.5);
				said(`${wasCut ? "cut" : "ends"} after ${body.length} bytes`);
			},
		],
		[1.2, () => {}],
	])();
	if (random.chance(0.15)) {
		const [name, value] = random.pick(ANSWER_HEADERS);
		headers[name] = value;
		said(`${name}: ${value}`);
	}
	if (random.chance(0.05)) {
		const packing = random.pick(Object.keys(PACKED));
		body = PACKED[packing](body);
		headers["content-encoding"] = packing;
		said(packing);
	}
	return { status, headers, body, wasCut };
}

/** `answer` with changes by the seed. `said` hears what was changed. */
export function mutated(answer, seed, said) {
	return async (call) => {
		const { real = call.res, record, target, json } = call;
		// What the two gateways send may differ where only the wording of a request does; the path and the model do not.
		const random = dice(
			`${seed}|${target.host}${target.path.split("?")[0]}|${json?.model}`,
		);
		const taken = await new Promise((resolve, reject) => {
			const res = new Taken(real, resolve);
			Promise.resolve(answer({ ...call, res })).catch(reject);
		});
		const { status, headers, body, wasCut } = changed(random, taken, said);
		delete headers["transfer-encoding"];
		delete headers["content-length"];
		const isBare = status === 204 || status === 304;
		if (
			!isBare &&
			!wasCut &&
			!/event-stream/.test(headers["content-type"]) &&
			random.chance(0.85)
		) {
			headers["content-length"] = body.length;
		}
		real.writeHead(status, headers);
		const edges = random.chance(0.3)
			? Array.from({ length: 1 + random.below(6) }, () =>
					random.below(body.length + 1),
				).sort((a, b) => a - b)
			: [];
		let from = 0;
		for (const edge of wasCut ? [...edges, body.length] : edges) {
			if (edge > from && !isBare) {
				real.write(body.subarray(from, edge));
				await sleep(2);
			}
			from = edge;
		}
		if (wasCut) {
			await sleep(20);
			cut(record, real);
			return;
		}
		// With its last bytes, because a gateway that has read all of an answer may hang up.
		real.end(isBare ? undefined : body.subarray(from));
	};
}
