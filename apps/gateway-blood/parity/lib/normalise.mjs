// Replaces the values that are random or read from the clock, and nothing else.
//
// An id is only replaced when it was seen in a place that is known to hold a generated id and has
// the format that place requires, and then it is replaced everywhere by the same placeholder. So a
// request id that differs between the response header and the log row still shows up as a difference.
// A time is only replaced when it lies inside the run (or a fixed distance from it), so a wrong
// window, lease or expiry shows up too.
import { createHash } from "node:crypto";

import { apart, inOrder } from "./judges.mjs";

const SHORT_ID = (length) => new RegExp(`^[0-9A-Za-z]{${length}}$`);
const HEX = (length) => new RegExp(`^[0-9a-f]{${length}}$`);
/**
 * Version 4 UUIDs, the ids of the Responses API, and those the gateway gives to Google's tool calls,
 * which have none (the scripted provider calls these two tools); numbered by first appearance. So are the blocks of the
 * AI SDK's streams, what the MCP server gives to its clients, the names in Redis made from that, and the API key as each sealed it.
 */
const GENERATED =
	/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|\b(?:resp|msg|fc|rs|ws|ig|conv|item|batch|cmp_gw|get_weather|(?:desk__)?get_time|patch|web_search|Edit)_[0-9A-Za-z]{24}\b|\bfile-[0-9A-Za-z]{24}\b|(?<=^|")[0-9A-Za-z]{24}(?=:\d+(?:$|"))|mcp_(?:at|rt|client|cs)_[\w-]{43}|mcp-oauth:[a-z]+:[0-9a-f]{64}|(?<=[?&]code=)[\w-]{43}|(?<="sealedApiKey":")[\w-]{16}\.[\w-]{22}\.[\w-]+|\b(?:text|reasoning)-[0-9A-Za-z]{8}\b/g;

/**
 * Fixed distances from now the gateway writes: rate-limit window, in-flight staleness, hold lease, the
 * life of a cached access token (3599 seconds less ten minutes), of a wallet's balance next to its holds,
 * and of a cost the worker has yet to bill.
 */
const MS_OFFSETS = [
	...[
		0, -60_000, -600_000, -86_400_000, -1_800_000, 90_000, 2_999_000, 120_000,
		600_000,
	],
	// The room of a turn in a conversation: the gateway timeout and five minutes.
	1_800_000,
	// How long the wallet of an end user holds a video that is asked for, and one that is being made.
	...[300_000, 7_200_000],
];
/** A sixtieth of a minute and of a day. */
const TOKEN_BUCKETS_MS = [1000, 1_440_000];
/**
 * Reset times: a fresh window, and the partly used window the rate-limit cases set up; the life of a batch, of its files
 * and of an MCP client.
 */
const SECOND_OFFSETS = [0, 60, 50, 55, 595, 120, 300, 10, 86_400, 2_592_000];
const SLACK_MS = 5;

const label = (offset, unit) =>
	offset === 0 ? "" : `${offset > 0 ? "+" : ""}${offset}${unit}`;

export const headerValue = (headers, name) =>
	headers.find(([key]) => key.toLowerCase() === name)?.[1];

export class Normaliser {
	/** `observation` is one run on one side; see `observe` in runner.mjs. */
	constructor(observation) {
		this.start = observation.startedAt;
		this.end = observation.endedAt;
		this.callerIds = observation.callerIds;
		this.filled = observation.filled;
		this.known = new Map();
		this.uuids = new Map();
		this.counts = new Map();
		// Each gateway reaches the scripted provider on a port of its own, see lib/upstream.mjs.
		this.provider = new RegExp(
			`(?<=127\\.0\\.0\\.1:)(?:${observation.providerPorts.join("|")})(?!\\d)`,
			"g",
		);
		observation.exchange.responses.forEach((response, index) => {
			this.learnTrace(response.headers, `response${index}`);
			this.learnRequestId(headerValue(response.headers, "x-request-id"), index);
		});
		observation.rows.forEach((text, index) => {
			let row;
			try {
				row = JSON.parse(text);
			} catch {
				return;
			}
			this.learn(row.id, SHORT_ID(20), `log-id-${index}`);
			this.learnRequestId(row.requestId, `row${index}`);
			this.learn(row.traceId, HEX(32), `trace-row${index}`);
			this.learn(
				row.upstreamClientRequestId,
				/^lgr_[0-9A-Za-z]{20}$/,
				`client-request-id-${index}`,
			);
		});
		// A failed row may name the row of a retry that nobody could make in the end.
		observation.rows.forEach((text, index) => {
			this.learn(
				/"retriedByLogId":"([0-9A-Za-z]{20})"/.exec(text)?.[1],
				SHORT_ID(20),
				`unwritten-log-id-${index}`,
			);
		});
		// Money is held under the id of a row that Redis may have no room for.
		const held = observation.commands.flatMap(({ args }) => [
			...args.join(" ").matchAll(/"field":"log:([0-9A-Za-z]{20})"/g),
		]);
		[...new Set(held.map(([, id]) => id))].forEach((id, index) =>
			this.learn(id, SHORT_ID(20), `held-log-id-${index}`),
		);
		// A replayed stream repeats the log id of the request that filled the response cache.
		observation.filled?.rows.forEach((text, index) => {
			this.learn(
				/"id":"([0-9A-Za-z]{20})"/.exec(text)?.[1],
				SHORT_ID(20),
				`filling-log-id-${index}`,
			);
		});
		apart(observation.upstream)
			.flatMap(inOrder)
			.forEach((request, index) => {
				this.learnTrace(request.headers, `upstream${index}`);
				for (const name of ["x-client-request-id", "x-ms-client-request-id"]) {
					this.learn(
						headerValue(request.headers, name),
						/^lgr_[0-9A-Za-z]{20}$/,
						`client-request-id-upstream${index}`,
					);
				}
				this.learnRequestId(
					headerValue(request.headers, "x-request-id"),
					`upstream${index}`,
				);
			});
		observation.tokens.forEach((request, index) =>
			this.learnTrace(request.headers, `token${index}`),
		);
		observation.exchange.responses.forEach(({ body }, index) =>
			this.learn(
				/^\{"id":"([0-9A-Za-z]{20})","object":"video"/.exec(
					body.toString("utf8"),
				)?.[1],
				SHORT_ID(20),
				`video-id-${index}`,
			),
		);
		this.learnVideos(observation);
		this.learnDigests(observation.exchange.responses);
		this.learnSearches(observation.exchange.responses);
		this.learnSearchBlocks(observation.exchange.responses);
		this.learnItems(observation.state);
		const values = [...this.known.keys()].sort((a, b) => b.length - a.length);
		this.pattern = values.length
			? new RegExp(
					`(?<![0-9A-Za-z])(?:${values.join("|")})(?![0-9A-Za-z])`,
					"g",
				)
			: undefined;
	}

	learn(value, format, name) {
		if (
			typeof value === "string" &&
			format.test(value) &&
			!this.known.has(value) &&
			!this.callerIds.includes(value)
		) {
			this.known.set(value, `<${name}>`);
		}
	}

	/** An id the caller sent is not random: it must come back unchanged. */
	learnRequestId(value, index) {
		// A web search round appends its number to the id it derives from.
		this.learn(
			value?.replace(/-ws\d+$/, ""),
			SHORT_ID(40),
			`request-id-${index}`,
		);
	}

	/** A video holds money under its id, also one that is refused and one of the request before. */
	learnVideos({ commands, state }) {
		const texts = [
			...commands.flatMap(({ args }) => args.slice(1)),
			...[...state].flatMap(([key, { value }]) => [key, value]),
		];
		const ids = texts
			.filter((text) => text?.includes?.("video:"))
			.flatMap((text) => [
				...text.matchAll(
					/video:(?:parity-org-\w+:)?([0-9A-Za-z]{20})(?![0-9A-Za-z])/g,
				),
			])
			.map(([, id]) => id);
		[...new Set(ids)].forEach((id, index) =>
			this.learn(id, SHORT_ID(20), `held-video-${index}`),
		);
	}

	/** `/v1/messages` names a search of the gateway's by chance, with digits that can look like a time. */
	learnSearchBlocks(responses) {
		const ids = responses.flatMap(
			({ body }) =>
				body.toString("utf8").match(/\bsrvtoolu_[0-9a-f]{32}\b/g) ?? [],
		);
		[...new Set(ids)].forEach((id, index) =>
			this.learn(id, /^srvtoolu_/, `search-${index}`),
		);
	}

	/** Which credential a tool call belongs to is remembered under half the SHA-256 of its random id. */
	learnDigests(responses) {
		const ids = new Set(
			responses.flatMap(
				({ body }) => body.toString("utf8").match(GENERATED) ?? [],
			),
		);
		[...ids].forEach((id, index) => {
			const digest = createHash("sha256").update(`call:${id}`).digest("hex");
			this.learn(digest.slice(0, 32), HEX(32), `digest-of-id-${index}`);
		});
		for (const { body } of responses) {
			const secret = /ek_[\w-]{43}/.exec(body.toString("utf8"))?.[0];
			if (secret) {
				const digest = createHash("sha256").update(secret).digest("hex");
				this.learn(secret, /^ek_/, "client-secret");
				this.learn(digest, HEX(64), "digest-of-client-secret");
			}
		}
	}

	/** What the AI SDK is told of a web search has ids the gateway makes up: 24 characters for a call, 16 for a source. */
	learnSearches(responses) {
		responses.forEach(({ body }, index) => {
			const text = body.toString("utf8");
			if (!text.includes('"providerExecuted":true')) {
				return;
			}
			const ids = text.matchAll(
				/"(?:toolCallId|id)":"([0-9A-Za-z]{24}|[0-9A-Za-z]{16})"/g,
			);
			[...new Set([...ids].map(([, id]) => id))].forEach((id, at) =>
				this.learn(id, /^/, `search-id-${index}-${id.length}-${at}`),
			);
		});
	}

	/** Stored items go by the hash of their content, which may hold a generated id. */
	learnItems(state) {
		for (const [key, { value }] of state) {
			const hash = /^storage responses:item:.*:(h_[0-9a-f]{32})$/.exec(
				key,
			)?.[1];
			const content = hash && value.replace(GENERATED, "");
			if (hash && content !== value) {
				const digest = createHash("sha256").update(content).digest("hex");
				this.learn(hash, /^h_/, `item-${digest.slice(0, 8)}`);
			}
		}
	}

	learnTrace(headers, name) {
		this.learn(headerValue(headers, "x-trace-id"), HEX(32), `trace-${name}`);
		const cloud = /^([0-9a-f]{32})\/(\d{1,20});o=[01]$/.exec(
			headerValue(headers, "x-cloud-trace-context") ?? "",
		);
		if (cloud) {
			this.learn(cloud[1], HEX(32), `trace-${name}`);
			this.learn(cloud[2], /^\d+$/, `span-${name}`);
			// `traceparent` carries the same span in hexadecimal; anything else stays visible.
			this.learn(
				BigInt(cloud[2]).toString(16).padStart(16, "0"),
				HEX(16),
				`span-${name}`,
			);
		}
	}

	/** Replaces ids and times in any text. */
	text(input) {
		let output = input
			.replace(this.provider, "<provider>")
			// How long the classifier of `smart` took, kept with the session it was asked for.
			.replace(/(\\*"latencyMs\\*":)\d{1,5}(?=[,}])/g, "$1<ms>")
			// Twice the milliseconds until 2096, when the holds of corpus/guests.mjs end.
			.replace(/(?<![\w.])44\d{11}(?!\w)/g, "<until-2096>");
		if (this.pattern) {
			output = output.replace(this.pattern, (value) => this.known.get(value));
		}
		// The secret of the request that filled the caches.
		output = output.replace(
			/(?<=client-secrets:)[0-9a-f]{64}/g,
			"<digest-of-another-client-secret>",
		);
		output = output.replace(GENERATED, (value) => {
			if (!this.uuids.has(value)) {
				// Each kind is counted by itself, so that one more or less of a kind shows only there.
				const kind =
					/^(?:mcp_(?:at|rt|client|cs)_|mcp-oauth:[a-z]+:|[a-z_]+_(?=[0-9A-Za-z]{24}$)|text-|reasoning-)/.exec(
						value,
					)?.[0] ?? (value.length === 24 ? "room-" : "uuid-");
				const count = (this.counts.get(kind) ?? 0) + 1;
				this.counts.set(kind, count);
				this.uuids.set(value, `<${kind}${count}>`);
			}
			return this.uuids.get(value);
		});
		output = output.replace(/(?<![\d.])1[789]\d{11}(?!\d)/g, (digits) => {
			const offset = this.offsetOf(Number(digits), MS_OFFSETS, 1);
			if (offset !== undefined) {
				return `<now${label(offset, "ms")}>`;
			}
			const filled = MS_OFFSETS.find((distance) =>
				this.whileFilling(Number(digits) - distance),
			);
			return filled === undefined
				? digits
				: `<cache-fill${label(filled, "ms")}>`;
		});
		output = output.replace(/(?<![\d.])1[789]\d{8}(?!\d)/g, (digits) => {
			// Whole seconds are too coarse to tell this run from the one just before that filled a cache.
			const offset =
				this.offsetOf(Number(digits), SECOND_OFFSETS, 1000) ??
				SECOND_OFFSETS.find((distance) =>
					this.whileFilling((Number(digits) - distance) * 1000, 1000),
				);
			return offset === undefined
				? digits
				: `<now-seconds${label(offset, "s")}>`;
		});
		// As Postgres writes them: a row that was changed by the request itself.
		output = output.replace(
			/\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{1,6}(?!\d)/g,
			(stamp) =>
				this.offsetOf(Date.parse(`${stamp.replace(" ", "T")}Z`), [0], 1) ===
				undefined
					? stamp
					: "<now-stamp>",
		);
		return output.replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, (iso) => {
			const at = Date.parse(iso);
			// The AI SDK gets the whole seconds of a chat as a date.
			const isNow =
				this.offsetOf(at, [0], 1) !== undefined ||
				(at % 1000 === 0 && this.offsetOf(at / 1000, [0], 1000) !== undefined);
			return isNow ? "<now-iso>" : iso;
		});
	}

	/** Token limits count in buckets of a sixtieth of their window, named by the time they begin. */
	bucketed(input) {
		const from = (this.filled?.startedAt ?? this.start) - SLACK_MS;
		return this.text(
			input.replace(/(?<![\d.])1[789]\d{11}(?!\d)/g, (digits) => {
				const value = Number(digits);
				const size = TOKEN_BUCKETS_MS.find(
					(bucket) => value % bucket === 0 && value + bucket > from,
				);
				return size && value <= this.end + SLACK_MS
					? `<bucket of ${size}ms>`
					: digits;
			}),
		);
	}

	offsetOf(value, offsets, unit) {
		// Seconds are the clock rounded down or up, so allow one unit on either side.
		const slack = unit === 1 ? SLACK_MS : unit;
		return offsets.find((offset) => {
			const at = (value - offset) * unit;
			return at >= this.start - slack && at <= this.end + slack;
		});
	}

	header([name, value]) {
		if (name.toLowerCase() === "date") {
			const at = Date.parse(value);
			const valid =
				new Date(at).toUTCString() === value &&
				at >= this.start - 2000 &&
				at <= this.end + 1000;
			return [name, valid ? "<http-date>" : value];
		}
		// What is left of the time a scan of pictures has, whole milliseconds and at most as many as any setting allows.
		if (/^x-deadline-ms$/i.test(name) && /^\d{1,5}$/.test(value)) {
			return [name, Number(value) <= 30_000 ? "<ms-left>" : value];
		}
		// A spend cap says to come back when the UTC day ends.
		if (
			/^(?:retry-after|ratelimit-reset)$/i.test(name) &&
			/^\d+$/.test(value)
		) {
			const midnight = new Date(this.end).setUTCHours(24, 0, 0, 0);
			const at = midnight - Number(value) * 1000;
			if (at >= this.start - 1000 && at <= this.end + 1000) {
				return [name, "<seconds-to-midnight>"];
			}
		}
		return [name, this.text(value)];
	}

	/** A log row: durations are whole milliseconds no longer than the run itself. */
	row(input) {
		return this.text(
			this.durations(
				input,
				"duration|durationMs|classifierDurationMs|classifierLatencyMs|imageDurationMs|waitMs|timeToFirstToken|timeToFirstReasoningToken",
			),
		);
	}

	/** A stored response: also says how many milliseconds into the stream each chunk came. */
	stored(input) {
		return this.text(this.durations(input, "duration|timestamp"));
	}

	durations(input, names) {
		const limit =
			Math.max(
				this.end - this.start,
				this.filled ? this.filled.endedAt - this.filled.startedAt : 0,
			) + SLACK_MS;
		return input.replace(
			new RegExp(`"(${names})":(\\d+)(?=[,}])`, "g"),
			(whole, name, digits) =>
				Number(digits) <= limit ? `"${name}":"<ms>"` : whole,
		);
	}

	/** Cached queries carry the time they were stored, which for a warm run is an earlier one. */
	whileFilling(value, slack = SLACK_MS) {
		return (
			this.filled !== undefined &&
			value >= this.filled.startedAt - slack &&
			value <= this.filled.endedAt + slack
		);
	}
}
