// Compares one run on gateway A with the same run on gateway B.
import { verify } from "node:crypto";

import { diffJson } from "./json-tokens.mjs";
import { apart, inOrder } from "./judges.mjs";
import { openLinks } from "./links.mjs";
import { Normaliser } from "./normalise.mjs";
import { SERVICE_ACCOUNT_KEYS } from "./providers.mjs";
import { isBackgroundKey } from "./state.mjs";

const TTL_SLACK_SECONDS = 3;
const CLOCK_SLACK_MS = 50;
const MIRROR_SKIP_MS = 5000;
const MIRROR_TTL_SECONDS = 14_400;
const THROTTLE = "swr:v2:throttle:";
const MIRROR = "swr:v2:";
const INDEX = "swr:v2:tables:";
const TOKEN = "gcp:service-account:access_token:";

/** `PARITY_CLIP` shows more of long values. */
const clip = (text, length = Number(process.env.PARITY_CLIP ?? 400)) =>
	text === undefined
		? "(absent)"
		: text.length > length
			? `${text.slice(0, length)}… (${text.length} chars)`
			: text;

/** Bytes as text, or as a hex dump when they are not valid UTF-8, so nothing is folded together. */
function decode(bytes) {
	const text = bytes.toString("utf8");
	return Buffer.from(text, "utf8").equals(bytes)
		? text
		: `hex:${bytes.toString("hex")}`;
}

/** Longest common subsequence diff: [" "|"-"|"+", item] in order. */
export function diffLists(a, b) {
	let head = 0;
	while (head < a.length && head < b.length && a[head] === b[head]) {
		head++;
	}
	let tail = 0;
	while (
		tail < a.length - head &&
		tail < b.length - head &&
		a[a.length - 1 - tail] === b[b.length - 1 - tail]
	) {
		tail++;
	}
	const left = a.slice(head, a.length - tail);
	const right = b.slice(head, b.length - tail);
	const table = Array.from(
		{ length: left.length + 1 },
		() => new Uint32Array(right.length + 1),
	);
	for (let i = left.length - 1; i >= 0; i--) {
		for (let j = right.length - 1; j >= 0; j--) {
			table[i][j] =
				left[i] === right[j]
					? table[i + 1][j + 1] + 1
					: Math.max(table[i + 1][j], table[i][j + 1]);
		}
	}
	const script = a.slice(0, head).map((item) => [" ", item]);
	let i = 0;
	let j = 0;
	while (i < left.length || j < right.length) {
		if (i < left.length && j < right.length && left[i] === right[j]) {
			script.push([" ", left[i]]);
			i++;
			j++;
		} else if (
			j >= right.length ||
			(i < left.length && table[i + 1][j] >= table[i][j + 1])
		) {
			script.push(["-", left[i++]]);
		} else {
			script.push(["+", right[j++]]);
		}
	}
	return [...script, ...a.slice(a.length - tail).map((item) => [" ", item])];
}

/** The changed lines of a list diff with a little context, ready to print. */
export function renderDiff(
	a,
	b,
	context = Number(process.env.PARITY_CONTEXT ?? 2),
) {
	const script = diffLists(a, b);
	const removed = script.filter(([mark]) => mark === "-");
	const added = script.filter(([mark]) => mark === "+");
	// A long line is cut around the place where it departs from its counterpart.
	const focus = ([mark, item]) => {
		const [own, others] = mark === "-" ? [removed, added] : [added, removed];
		const other =
			others[own.findIndex(([, candidate]) => candidate === item)]?.[1] ?? "";
		let at = 0;
		while (at < item.length && item[at] === other[at]) {
			at++;
		}
		const from = item.length > 300 && at > 150 ? at - 80 : 0;
		return (from ? "…" : "") + clip(item.slice(from), 300);
	};
	const lines = [];
	let skipped = false;
	script.forEach((entry, index) => {
		const near = script
			.slice(Math.max(0, index - context), index + context + 1)
			.some(([other]) => other !== " ");
		if (!near) {
			skipped = true;
			return;
		}
		if (skipped && lines.length > 0) {
			lines.push("  …");
		}
		skipped = false;
		const [mark, item] = entry;
		lines.push(`${mark} ${mark === " " ? clip(item, 160) : focus(entry)}`);
	});
	return lines.join("\n");
}

class Differences {
	constructor() {
		this.list = [];
	}

	add(area, path, a, b, detail) {
		// Whether A says all that B does, which is something, and goes on, both as texts or as JSON strings.
		const said = b?.replace(/"$/, "") ?? "";
		const goesOn = said.length > 1 && a !== undefined && a.startsWith(said);
		this.list.push({ area, path, a: clip(a), b: clip(b), goesOn, detail });
	}

	equal(area, path, a, b) {
		if (a !== b) {
			this.add(area, path, String(a), String(b));
		}
	}

	/** Text that is JSON, an event stream or neither, compared byte for byte. */
	text(area, path, a, b) {
		if (a === b) {
			return;
		}
		if (a.includes("\n") || b.includes("\n")) {
			const split = (text) =>
				text.split(/(?<=\n)/).map((l) => JSON.stringify(l));
			this.add(area, path, a, b, renderDiff(split(a), split(b)));
			return;
		}
		const fields = diffJson(a, b);
		if (!fields?.length) {
			let at = 0;
			while (a[at] === b[at]) {
				at++;
			}
			const from = Math.max(0, at - 40);
			this.add(
				area,
				path,
				a.slice(from),
				b.slice(from),
				`first difference at character ${at}`,
			);
			return;
		}
		for (const field of fields) {
			this.add(area, `${path}.${field.path}`, field.a, field.b);
		}
	}

	headers(area, path, a, b) {
		const names = (list) => list.map(([name]) => name);
		for (const name of new Set([...names(a), ...names(b)])) {
			const pick = (list) =>
				list
					.filter(([key]) => key === name)
					.map(([, value]) => value)
					.join(" | ") || undefined;
			const [left, right] = [pick(a), pick(b)];
			if (
				left !== right ||
				names(a).includes(name) !== names(b).includes(name)
			) {
				this.add(area, `${path}.${name}`, left, right);
			}
		}
		if ([...names(a)].sort().join() === [...names(b)].sort().join()) {
			this.equal(
				area,
				`${path} order`,
				names(a).join(", "),
				names(b).join(", "),
			);
		}
	}
}

function compareResponses(out, a, b) {
	const [left, right] = [a.exchange, b.exchange];
	out.equal("response", "count", left.responses.length, right.responses.length);
	out.equal("response", "timed out", left.timedOut, right.timedOut);
	out.equal("response", "socket error", left.error, right.error);
	// How much of a body without an end had arrived is chance.
	if (!left.hungUp) {
		out.equal("response", "extra bytes", left.extraBytes, right.extraBytes);
	}
	for (
		let i = 0;
		i < Math.min(left.responses.length, right.responses.length);
		i++
	) {
		const [x, y] = [left.responses[i], right.responses[i]];
		const at = left.responses.length > 1 ? `#${i} ` : "";
		out.equal("response", `${at}status`, x.statusLine, y.statusLine);
		out.equal("response", `${at}framing`, x.framing, y.framing);
		out.equal("response", `${at}complete`, x.complete, y.complete);
		const visible = (side, response) =>
			response.headers.map((header) => side.normaliser.header(header));
		out.headers("response", `${at}header`, visible(a, x), visible(b, y));
		// A client that hangs up sees however much had arrived, so only the common part is fixed.
		let [bodyA, bodyB] = [openLinks(decode(x.body)), openLinks(decode(y.body))];
		if (left.hungUp) {
			const events = Math.min(
				bodyA.split("\n\n").length,
				bodyB.split("\n\n").length,
			);
			const cut = (text) =>
				text
					.split("\n\n")
					.slice(0, events - 1)
					.join("\n\n");
			[bodyA, bodyB] = [cut(bodyA), cut(bodyB)];
		}
		out.text(
			"response",
			`${at}body`,
			a.normaliser.text(bodyA),
			b.normaliser.text(bodyB),
		);
	}
}

/**
 * An access token lives in process memory for an hour, so the first request that needs one fetches it
 * and the rest do not. Two sides that served different requests before may differ in who fetches it:
 * excused when the side that did less with tokens is one that already had one. Tokens for requests are
 * kept in Redis; one that is not was bought for the traces, which are sent when it suits each process.
 */
function excusedToken(a, b) {
	const kept = ({ commands }) =>
		commands.filter(({ args }) => args[1]?.startsWith(TOKEN)).length;
	if (kept(a) + kept(b) === 0 && a.tokens.length * b.tokens.length === 0) {
		return true;
	}
	const [left, right] = [a.tokens.length + kept(a), b.tokens.length + kept(b)];
	return left !== right && (left < right ? a : b).hadToken;
}

/** Token requests with the signed statement opened: its claims, and whether the signature holds. */
function signed(requests) {
	return requests.map((request) => {
		const body = request.body
			.toString("utf8")
			.replace(
				/assertion=([^.&]+)\.([^.&]+)\.([^.&]+)/,
				(_, head, claims, signature) => {
					const open = (part) =>
						Buffer.from(part, "base64url").toString("utf8");
					const valid = verify(
						"RSA-SHA256",
						Buffer.from(`${head}.${claims}`),
						SERVICE_ACCOUNT_KEYS.publicKey,
						Buffer.from(signature, "base64url"),
					);
					const iat = Number(/"iat":(\d+)/.exec(open(claims))?.[1]);
					const lasting = open(claims).replace(
						/"exp":(\d+)/,
						(__, exp) => `"exp":"iat+${Number(exp) - iat}"`,
					);
					return `assertion=${open(head)}.${lasting}.${valid ? "valid" : "invalid"}`;
				},
			);
		return { ...request, body: Buffer.from(body) };
	});
}

function compareUpstream(out, a, b) {
	const [left, right] = [apart(a.upstream), apart(b.upstream)];
	compareRequests(out, "", a, b, inOrder(left[0]), inOrder(right[0]));
	compareRequests(out, "judge ", a, b, left[1], right[1]);
	if (!excusedToken(a, b)) {
		compareRequests(out, "token ", a, b, signed(a.tokens), signed(b.tokens));
	}
}

const BOUNDARY =
	/^multipart\/form-data; boundary=(----formdata-undici-0\d{11})$/;

/** undici draws the boundary of a form. It has to look like one, and says nothing else. */
function withoutBoundary(request) {
	const [, type] =
		request.headers.find(([name]) => /^content-type$/i.test(name)) ?? [];
	const drawn = BOUNDARY.exec(type ?? "")?.[1];
	if (!drawn) {
		return request;
	}
	const plain = (text) => text.replaceAll(drawn, "<boundary>");
	return {
		...request,
		headers: request.headers.map(([name, value]) => [name, plain(value)]),
		body: Buffer.from(plain(request.body.toString("latin1")), "latin1"),
	};
}

const BUCKET = /^https?:\/\/[^/]+\/(?:upload\/)?storage\/v1\/b\//;

/** Google's library for its storage and a gateway of its own agree on who asks for what, not on how a client says hello. */
function fromAnyClient(request) {
	if (!BUCKET.test(request.url)) {
		return request;
	}
	return {
		...request,
		headers: request.headers
			.map(([key, value]) => [key.toLowerCase(), value])
			.filter(([key]) => key === "authorization" || key === "content-type")
			.sort(),
	};
}

function compareRequests(out, name, a, b, left, right) {
	out.equal("upstream", `${name}requests`, left.length, right.length);
	for (let i = 0; i < Math.min(left.length, right.length); i++) {
		const [x, y] = [left[i], right[i]].map(withoutBoundary).map(fromAnyClient);
		const at = `${name}${left.length > 1 ? `#${i} ` : ""}`;
		const lineOf = (side, { method, url, httpVersion }) =>
			openLinks(
				`${method} ${BUCKET.test(url) ? side.normaliser.text(decodeURIComponent(url)) : url} HTTP/${httpVersion}`,
			);
		out.equal("upstream", `${at}request line`, lineOf(a, x), lineOf(b, y));
		out.headers(
			"upstream",
			`${at}header`,
			x.headers.map((header) => a.normaliser.header(header)),
			y.headers.map((header) => b.normaliser.header(header)),
		);
		out.text(
			"upstream",
			`${at}body`,
			a.normaliser.text(decode(x.body)),
			b.normaliser.text(decode(y.body)),
		);
		out.equal(
			"upstream",
			`${at}gateway hung up`,
			x.gatewayHungUp,
			y.gatewayHungUp,
		);
	}
}

function compareRows(out, a, b) {
	out.equal("log", "rows", a.rows.length, b.rows.length);
	for (let i = 0; i < Math.min(a.rows.length, b.rows.length); i++) {
		const at = a.rows.length > 1 ? `#${i}` : "row";
		out.text(
			"log",
			at,
			a.normaliser.row(a.rows[i]),
			b.normaliser.row(b.rows[i]),
		);
	}
}

/** The mirror claims a side made in this run, by key: SET <throttle key> 1 EX 30 NX. */
function claimsOf(side) {
	const claims = new Map();
	for (const { args, at, pid } of side.commands) {
		if (args[0].toLowerCase() === "set" && args[1].startsWith(THROTTLE)) {
			claims.set(args[1], [...(claims.get(args[1]) ?? []), { at, pid }]);
		}
	}
	return claims;
}

/**
 * A process writes the stale mirror of a cached query only when it has not checked that key during
 * the last 5 seconds (SWR_MIRROR_LOCAL_SKIP_MS in packages/cache/src/swr.ts). Those 5 seconds are in
 * process memory, so two gateways that served different requests before legitimately differ. A
 * missing mirror write is excused only when that very side claimed that very key recently enough.
 */
function excusedMirrors(a, b) {
	const [left, right] = [claimsOf(a), claimsOf(b)];
	const excused = new Set();
	const earlier = (side, key) =>
		[...side.earlierClaims]
			.filter(([owner]) => owner.endsWith(` ${key}`))
			.map(([owner, at]) => ({ at, pid: Number(owner.split(" ")[0]) }));
	for (const key of new Set([...left.keys(), ...right.keys()])) {
		const [mine, other] = [left.get(key) ?? [], right.get(key) ?? []];
		if (mine.length === other.length) {
			continue;
		}
		const fewer = mine.length < other.length ? a : b;
		const more = fewer === a ? b : a;
		const claimed = (side, own) => [...earlier(side, key), ...own];
		const skipped = claimed(fewer, fewer === a ? mine : other).some(
			({ at }) => at > fewer.startedAt - MIRROR_SKIP_MS,
		);
		// The side that claimed more must have waited 5 seconds between its claims.
		const claims = claimed(more, more === a ? mine : other);
		const waited = claims.every(({ at, pid }) =>
			claims.every(
				(previous) =>
					previous.pid !== pid ||
					previous.at >= at ||
					at - previous.at >= MIRROR_SKIP_MS - CLOCK_SLACK_MS,
			),
		);
		if (skipped && waited) {
			excused.add(key.slice(THROTTLE.length));
		}
	}
	// Caches filled by such a pair of runs differ in the same mirrors.
	if (a.filled && b.filled) {
		excusedMirrors(a.filled, b.filled).forEach((key) => excused.add(key));
	}
	return excused;
}

function withoutMirrors(commands, excused) {
	const kept = [];
	for (let i = 0; i < commands.length; i++) {
		const [name, key, member] = commands[i].args;
		const command = name.toLowerCase();
		if (command === "set") {
			const suffix = key.startsWith(THROTTLE)
				? key.slice(THROTTLE.length)
				: key.slice(MIRROR.length);
			if (key.startsWith(MIRROR) && excused.has(suffix)) {
				continue;
			}
		}
		if (
			command === "sadd" &&
			key.startsWith(INDEX) &&
			excused.has(member.slice(MIRROR.length))
		) {
			const next = commands[i + 1]?.args;
			if (next?.[0].toLowerCase() === "expire" && next[1] === key) {
				i++;
			}
			continue;
		}
		kept.push(commands[i]);
	}
	return kept;
}

/** Limits on tokens per minute and per day, of a provider or of a key. */
const TOKEN_LIMIT = /^rate_limit:provider_(?:cap|key|key_model):tp[md]:/;

/** Two requests land in one bucket or in two, depending on the second; the sum is what counts. */
function inOneBucket(side, buckets) {
	const isKnown = ([start]) => side.normaliser.bucketed(start) !== start;
	const sum = buckets
		.filter(isKnown)
		.reduce((total, [, tokens]) => total + Number(tokens), 0);
	return [
		["all buckets", String(sum)],
		...buckets.filter((bucket) => !isKnown(bucket)),
	];
}

/** A key or a value of the main Redis, with what is random or read from the clock left out. */
const inMain = (side, key, text) =>
	TOKEN_LIMIT.test(key)
		? side.normaliser.bucketed(text)
		: side.normaliser.text(text);

const render = (side, { args, lua, store }) =>
	`${lua ? "  lua " : ""}${args
		.map((arg, index) => {
			// The row itself is compared field by field in the "log" area.
			if (args[0].toLowerCase() === "lpush" && index === 2) {
				return "<log-row>";
			}
			// Whole seconds left of a life of 2,999, which a millisecond ago were one more.
			if (args[1]?.startsWith(TOKEN) && /^299[89]$/.test(arg)) {
				return "<token-life>";
			}
			// What is left of the five minutes an envelope is good for, which both gateways get one after the other.
			if (
				args[1]?.startsWith("airside-inference:") &&
				/^2[5-9]\d{4}$/.test(arg)
			) {
				return "<envelope-life>";
			}
			// What is left of the thirty days a stored response is kept.
			if (
				args[lua ? 1 : 3]?.startsWith("responses:gen-in:") &&
				/^25[89]\d{4}$/.test(arg)
			) {
				return "<rest-of-its-life>";
			}
			return store === "storage"
				? side.normaliser.stored(arg)
				: inMain(side, args[1] ?? "", arg);
		})
		.map((arg) => (/^[^\s"]+$/.test(arg) ? arg : JSON.stringify(arg)))
		.join(" ")}`;

/** Looking up a cached query together with the stamps of its tables. */
const isCachedRead = (line) =>
	/^m?get(?: "?drizzle:(?:cache|tables):\S+)+$/i.test(line);

/**
 * A lookup has no side effect, so lookups with nothing but lookups between them may come in any order.
 * Each such stretch is sorted; a missing or an extra one still shows.
 */
function sortReads(lines) {
	const sorted = [];
	let stretch = [];
	const close = () => {
		sorted.push(...stretch.sort());
		stretch = [];
	};
	for (const line of lines) {
		if (isCachedRead(line)) {
			stretch.push(line);
		} else {
			close();
			sorted.push(line);
		}
	}
	close();
	return sorted;
}

/** Cache traffic: looking up, filling and indexing cached queries. */
const isCache = (line) => /^\s*\S+ "?(?:drizzle|swr):/.test(line);

/** Asking how much of a provider's or a provider key's limit is left, which follows such a lookup. */
const CAP_KEY = /rate_limit:provider_(?:cap|key|key_model):[^\s"]+/;
const isConcurrent = (line) =>
	isCache(line) ||
	(CAP_KEY.test(line) && !/^\s*(?:zadd|hincrby|p?expire) /i.test(line));

/** What of `lines` the other side did not send. Cache traffic that only came at another place was sent. */
function unmatched(lines, others) {
	const rest = [...others];
	return lines.filter((line) => {
		const at = isConcurrent(line) ? rest.indexOf(line) : -1;
		if (at !== -1) {
			rest.splice(at, 1);
		}
		return at === -1;
	});
}

/**
 * TypeScript starts several lookups at once, one per candidate, so in a cold run the order in which
 * their fills reach Redis depends on which Postgres answer lands first. Lines may only swap when they
 * belong to different lookups: everything else keeps its order, and so does each key's own history.
 */
function onlyConcurrentCacheMoved(a, b) {
	const sorted = (lines) => [...lines].sort().join("\n");
	// Without a fill nothing waited for Postgres, and lookups leave in program order.
	const fills = a.some((line) =>
		/^(?:setex "?drizzle:cache:|set "?swr:)/i.test(line),
	);
	if (!fills || sorted(a) !== sorted(b)) {
		return false;
	}
	const effects = (lines) =>
		lines.filter((line) => !isConcurrent(line)).join("\n");
	if (effects(a) !== effects(b)) {
		return false;
	}
	const histories = (lines) => {
		const byKey = new Map();
		for (const line of lines.filter(isConcurrent)) {
			const key = CAP_KEY.exec(line)?.[0] ?? line.trim().split(" ")[1];
			byKey.set(key, `${byKey.get(key) ?? ""}${line.split(" ")[0]}\n`);
		}
		return JSON.stringify([...byKey].sort());
	};
	return histories(a) === histories(b);
}

/** What writing a log row does besides reading cached rows. */
const ROW_WORK =
	/^\s*(?:(?:incrbyfloat|expire) "?spend_cap:|set "?org_activity:|lpush "?log_queue|\w+ "?internal_credential_calls)/i;

/**
 * The row of a request classifier is written beside the request it rates, which goes on meanwhile, and so are the
 * discounts looked up for the log's comparison while the session of `smart` is read. Where these commands end up among
 * those of the request is chance on both sides; all of them have to be there. A lookup that is under way serves whoever
 * asks for the same meanwhile, so how often a cached query is looked up is chance as well.
 */
function onlyRowBesideMoved(side, a, b) {
	const sorted = (lines) =>
		lines
			.filter(
				(line, at) =>
					!/^\s*mget "?drizzle:cache:/.test(line) || lines.indexOf(line) === at,
			)
			.sort()
			.join("\n");
	const own = (lines) =>
		lines
			.filter((line) => !ROW_WORK.test(line) && !isConcurrent(line))
			.join("\n");
	return (
		side.rows.some((row) =>
			/"usedProvider":"typesafe"|"requestedModel":"(?:[^"/]+\/)?smart"/.test(
				row,
			),
		) &&
		sorted(a) === sorted(b) &&
		own(a) === own(b)
	);
}

/** Giving back the place of a request among those an organization may have at once, and with it what was held for its cost. */
const SLOT = /^\s*(?:zrem "?rate_limit:org_inflight|hdel "?spend_hold:)/i;

/** Whether nothing else came in another order. */
function onlySlotMoved(a, b) {
	const [slotA, slotB] = [a, b].map((lines) =>
		lines.filter((line) => SLOT.test(line)).join("\n"),
	);
	const [restA, restB] = [a, b].map((lines) =>
		sortReads(lines.filter((line) => !SLOT.test(line))),
	);
	return (
		slotA !== "" &&
		slotA === slotB &&
		(restA.join("\n") === restB.join("\n") ||
			onlyConcurrentCacheMoved(restA, restB))
	);
}

function compareCommands(out, a, b, excused) {
	const isMirror = ({ args }) => args[1]?.startsWith(MIRROR) ?? false;
	const skipToken = excusedToken(a, b);
	// Mirror bookkeeping is detached from the request in TypeScript, so it is a list of its own.
	const lists = [
		[
			"redis",
			"main",
			(command) => command.store === "main" && !isMirror(command),
		],
		["redis", "storage", (command) => command.store === "storage"],
		[
			"mirror",
			"mirror",
			(command) => command.store === "main" && isMirror(command),
		],
	];
	const inOrderSent = new Map();
	const outcomes = lists.map(([area, name, belongs]) => {
		const lines = (side) =>
			withoutMirrors(side.commands, excused)
				.filter(belongs)
				.filter(({ args }) => !skipToken || !args[1]?.startsWith(TOKEN))
				.map((command) => render(side, command));
		const sent = [lines(a), lines(b)];
		// Without the traffic of the caches, which comes in a new order nearly every time.
		inOrderSent.set(
			name,
			sent.map((all) => all.filter((line) => !isConcurrent(line))),
		);
		if (sent[0].join("\n") === sent[1].join("\n")) {
			return "same";
		}
		const [left, right] = sent.map(sortReads);
		if (
			left.join("\n") === right.join("\n") ||
			onlyConcurrentCacheMoved(left, right) ||
			(area === "redis" && onlyRowBesideMoved(a, left, right))
		) {
			return "reordered";
		}
		if (area === "redis" && onlySlotMoved(...sent)) {
			const after = (lines) =>
				lines[lines.findIndex((line) => SLOT.test(line)) - 1];
			out.add(
				area,
				`${name} place of the slot`,
				`after ${after(sent[0])}`,
				`after ${after(sent[1])}`,
				renderDiff(left, right),
			);
			return "different";
		}
		const script = diffLists(left, right);
		const marked = (wanted) =>
			script.filter(([mark]) => mark === wanted).map(([, line]) => line);
		const [gone, added] = [marked("-"), marked("+")];
		const sameSet =
			[...gone].sort().join("\n") === [...added].sort().join("\n");
		const told = sameSet
			? [gone, added]
			: [unmatched(gone, added), unmatched(added, gone)];
		out.add(
			area,
			`${name} ${sameSet ? "command order" : "commands"}`,
			...told.map((list) => list.join("\n") || undefined),
			renderDiff(left, right),
		);
		return "different";
	});
	return {
		commandOrder: ["different", "reordered", "same"].find((outcome) =>
			outcomes.includes(outcome),
		),
		sent: inOrderSent.get("main"),
	};
}

/** Entries a case put there itself (`before`) carry the time it did; only their number counts. */
function withoutPrepared(type, value) {
	if (type === "zset") {
		const own = [];
		let prepared = 0;
		for (let i = 0; i < value.length; i += 2) {
			if (/:parity-\d+$/.test(value[i])) {
				prepared++;
			} else {
				own.push(value[i], value[i + 1]);
			}
		}
		return prepared ? [`${prepared} prepared entries`, ...own] : own;
	}
	return type === "hash"
		? value.map(([field, held]) => [
				field,
				field === "parity-hold" ? "prepared" : held,
			])
		: value;
}

/**
 * What has to hold for stale mirrors whatever their format: a throttle marker always comes with a
 * copy that lives 4 hours, and with nothing skipped both sides index copies under the same tables.
 */
function compareMirrorShape(out, a, b) {
	const orphans = ({ state }) =>
		[...state.keys()]
			.filter((key) => key.startsWith(THROTTLE))
			.map((key) => MIRROR + key.slice(THROTTLE.length))
			.filter((copy) => !(state.get(copy)?.ttl > MIRROR_TTL_SECONDS - 300))
			.join("\n");
	for (const [side, name] of [
		[a, "A"],
		[b, "B"],
	]) {
		if (orphans(side)) {
			out.add(
				"mirror",
				`shape: marker without a copy on ${name}`,
				orphans(side),
				undefined,
			);
		}
	}
	if (a.strict && !a.filled) {
		const tables = ({ state }) =>
			[...state.keys()]
				.filter((key) => key.startsWith(INDEX))
				.sort()
				.join("\n");
		out.equal("mirror", "shape: indexed tables", tables(a), tables(b));
	}
}

const HOLDS = /spend_hold:wallet:/;

function compareState(out, a, b, excused) {
	const skipToken = excusedToken(a, b);
	const view = (side) => {
		const entries = new Map();
		for (const [key, entry] of side.state) {
			if (
				isBackgroundKey(key) ||
				key.startsWith("log_queue_") ||
				(skipToken && key.startsWith(TOKEN))
			) {
				continue;
			}
			const suffix = key.startsWith(THROTTLE)
				? key.slice(THROTTLE.length)
				: key.slice(MIRROR.length);
			if (key.startsWith(MIRROR) && excused.has(suffix)) {
				continue;
			}
			let { value } = entry;
			let partial = false;
			if (key.startsWith(INDEX)) {
				const members = value.filter(
					(m) => !excused.has(m.slice(MIRROR.length)),
				);
				partial = members.length !== value.length;
				value = members;
				if (members.length === 0) {
					continue;
				}
			}
			value = withoutPrepared(entry.type, value);
			if (entry.type === "hash" && TOKEN_LIMIT.test(key)) {
				value = inOneBucket(side, value);
			}
			const text = typeof value === "string" ? value : JSON.stringify(value);
			const shown = key.startsWith("storage ")
				? side.normaliser.stored(text)
				: inMain(side, key, text);
			const name = side.normaliser.text(key);
			const found = {
				type: entry.type,
				// The holds of a wallet go by the ids of log rows, whose order is chance.
				value: HOLDS.test(key)
					? JSON.stringify(JSON.parse(shown).sort())
					: shown,
				ttl: partial ? undefined : entry.ttl,
			};
			// Items with the same words and ids of their own have one name here, and Redis lists them in any order.
			const twin = entries.get(name);
			if (twin) {
				found.value = [...twin.value.split("\n"), found.value]
					.sort()
					.join("\n");
			}
			entries.set(name, found);
		}
		return entries;
	};
	const [left, right] = [view(a), view(b)];
	// A key written early in a long run has less life left than one written late in it.
	const slack = [a, b, a.filled, b.filled].reduce(
		(sum, run) => sum + (run ? (run.endedAt - run.startedAt) / 1000 : 0),
		TTL_SLACK_SECONDS,
	);
	compareMirrorShape(out, a, b);
	const mirrors = (entries) =>
		[...entries]
			.filter(([key]) => key.startsWith(MIRROR))
			.map(([key, { type, value }]) => `${key} ${type} ${value}`)
			.sort();
	const [mirrorsA, mirrorsB] = [mirrors(left), mirrors(right)];
	if (mirrorsA.join("\n") !== mirrorsB.join("\n")) {
		out.add(
			"mirror",
			"mirror entries",
			mirrorsA.filter((entry) => !mirrorsB.includes(entry)).join("\n") ||
				undefined,
			mirrorsB.filter((entry) => !mirrorsA.includes(entry)).join("\n") ||
				undefined,
			renderDiff(mirrorsA, mirrorsB, 0),
		);
	}
	for (const key of new Set([...left.keys(), ...right.keys()])) {
		const [x, y] = [left.get(key), right.get(key)];
		if (key.startsWith(MIRROR) && (!x || !y || x.value !== y.value)) {
			continue;
		}
		if (!x || !y) {
			out.add(
				"state",
				key,
				x && `${x.type} ${x.value}`,
				y && `${y.type} ${y.value}`,
			);
			continue;
		}
		out.equal("state", `${key} type`, x.type, y.type);
		out.text("state", key, x.value, y.value);
		if (
			x.ttl !== undefined &&
			y.ttl !== undefined &&
			(x.ttl < 0 !== y.ttl < 0 || Math.abs(x.ttl - y.ttl) > slack)
		) {
			out.add("state", `${key} ttl`, `${x.ttl}s`, `${y.ttl}s`);
		}
	}
	for (const [side, name] of [
		[a, "A"],
		[b, "B"],
	]) {
		for (const [key, entry] of side.state) {
			if (
				/^(?:spend_hold:|rate_limit:org_inflight)/.test(key) &&
				!side.expectHeld
			) {
				out.add(
					"state",
					`${key} not released by ${name}`,
					JSON.stringify(entry.value),
					undefined,
				);
			}
		}
	}
}

/** Returns every difference between two observations of the same case. */
export function compare(a, b) {
	a.normaliser = new Normaliser(a);
	b.normaliser = new Normaliser(b);
	const out = new Differences();
	compareResponses(out, a, b);
	compareUpstream(out, a, b);
	compareRows(out, a, b);
	const [changedA, changedB] = [a, b].map(({ changed, normaliser }) =>
		normaliser.text(JSON.stringify(changed) ?? "none"),
	);
	out.text("database", "changed rows", changedA, changedB);
	const excused = excusedMirrors(a, b);
	const { commandOrder, sent } = compareCommands(out, a, b, excused);
	compareState(out, a, b, excused);
	return {
		differences: out.list,
		commandOrder,
		sent,
		excusedMirrors: excused.size,
	};
}
