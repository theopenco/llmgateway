// A stage for the compiled realtime sessions of TypeScript: sockets, clock, database, Redis and provider
// are made of paper. Everything a session does is written down in order, and everything it waits for is
// answered when the script says so.
import { EventEmitter } from "node:events";
import { createRequire, registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

const root = process.env.WT;
const dist = `${root}/apps/gateway/dist`;
export const { Decimal } = createRequire(`${root}/apps/gateway/package.json`)(
	"decimal.js",
);

/** The names each replaced module exports; `globalThis.stage` holds what they do. */
const replaced = {
	"../chat/tools/convert-images-to-base64.js": ["resolveImageFetchTimeoutMs"],
	"../lib/client-abort.js": ["raceClientAbort"],
	"@llmgateway/actions": [
		"logRefusedUrl",
		"processImageUrl",
		"withRefusedUrlContext",
	],
	"@llmgateway/shared/url-safety-node": ["assertSafeResolvedUserUrl"],
	"../lib/provider-rate-limit.js": ["checkProviderRateLimit"],
	"@llmgateway/db": ["getEffectiveDiscount", "shortid"],
	"@llmgateway/logger": ["logger"],
	"./account-gate.js": ["authorizeAccount", "availableCredits"],
	"./billing.js": [
		"closeRealtimeSessionRecord",
		"markRealtimeSessionUpstream",
		"recordLiveUsage",
		"recordRealtimeResponse",
		"recordRealtimeTranscription",
	],
	"./catalog.js": ["findRealtimeTranscriptionMapping"],
	"./connect-upstream.js": ["discardUpstream", "maxMessageBytes"],
	"./leases.js": [
		"LEASE_HEARTBEAT_INTERVAL_MS",
		"releaseRealtimeLease",
		"renewRealtimeLease",
	],
	"./preflight.js": ["getRealtimeCreditBalance"],
	"./turn-denial-log.js": ["logRealtimeTurnDenial"],
	"./upstream-model.js": ["getRealtimeUpstreamModel"],
};

registerHooks({
	resolve(specifier, context, next) {
		const names =
			/dist\/realtime\/((gemini-|elevenlabs-|live-)?session|image-input|mcp)\.js$/.test(
				context.parentURL ?? "",
			) && replaced[specifier];
		if (!names) {
			return next(specifier, context);
		}
		const code = names
			.map((name) => `export const ${name} = globalThis.stage.${name};`)
			.join("\n");
		return {
			url: `data:text/javascript,${encodeURIComponent(code)}`,
			shortCircuit: true,
		};
	},
});

const START = 1_790_000_000_000;
const realImmediate = setImmediate;
const flush = async () => {
	for (let i = 0; i < 4; i++) {
		await new Promise((resolve) => {
			realImmediate(resolve);
		});
	}
};

/** What the running session did since the last step, and what it waits for. */
let trace = [];
let asks = new Map();
let asked = 0;
let ids = 0;
let now = START;
let timers = new Map();
let nextTimer = 0;

const ask = (...what) =>
	new Promise((resolve, reject) => {
		asked++;
		asks.set(asked, { kind: what[0], resolve, reject });
		trace.push(["ask", asked, ...what]);
	});
/** What the errand for the pictures or the tools of one event found, one entry after the other. */
const errands = new WeakMap();
const oneByOne = async (kind, signal) => {
	if (!errands.has(signal)) {
		errands.set(signal, [...(await ask(kind))]);
	}
	return errands.get(signal).shift();
};
/** Which model an errand is about. The other kinds have one alone. */
const about = (match) =>
	setting.transcribers ? [match.modelId, match.mapping.providerId] : [];
/** A row as both gateways can print it. */
function usageRow(row) {
	const { usage, costs, increment } = row;
	const zero = "0";
	const [key, duration, size, status, counts, money] = costs?.inputCost
		? row.responseId
			? [
					["response:", row.responseId],
					row.durationMs,
					row.responseSizeBytes,
					row.responseStatus,
					usage,
					[
						costs.inputCost,
						costs.cachedInputCost,
						costs.audioInputCost,
						costs.imageInputCost,
						costs.outputCost,
						costs.audioOutputCost,
						costs.totalCost,
					],
				]
			: [
					["transcription:", `${row.itemId}:${row.contentIndex}`],
					0,
					row.responseSizeBytes,
					"completed",
					usage,
					[
						costs.inputCost,
						zero,
						costs.audioInputCost,
						zero,
						costs.outputCost,
						zero,
						costs.totalCost,
					],
				]
		: [
				["", `live:${usage.seconds}`],
				(increment.activeSeconds + increment.pausedSeconds) * 1000,
				0,
				row.status,
				{
					seconds: usage.seconds,
					activeSeconds: usage.activeSeconds,
					pausedSeconds: usage.pausedSeconds,
					billedActiveSeconds: increment.activeSeconds,
					billedPausedSeconds: increment.pausedSeconds,
				},
				[zero, zero, row.totalCost, zero, zero, zero, row.totalCost],
			];
	return JSON.stringify([
		key.join(""),
		key[1],
		duration,
		size,
		// The database gets UTF-8.
		status.toWellFormed(),
		counts,
		money.map(String),
		row.pricingSnapshot,
		row.discount,
	]);
}

const { raceClientAbort } = await import(
	pathToFileURL(`${dist}/lib/client-abort.js`).href
);

globalThis.stage = {
	checkProviderRateLimit: async (_organization, providerId, modelId) =>
		await ask("rate", ...about({ modelId, mapping: { providerId } })),
	getEffectiveDiscount: async (_organization, providerId, modelId) =>
		await ask("discount", ...about({ modelId, mapping: { providerId } })),
	resolveImageFetchTimeoutMs: () => 1e12,
	processImageUrl: async (url, _isProduction, _limit, _plan, signal) => {
		const picture = await oneByOne("images", signal);
		if (picture === "fail") {
			throw new Error(`no picture at ${url}`);
		}
		const [mimeType, data] = picture ?? ["image/png", "iVBORw0KGgo="];
		return { mimeType, data };
	},
	logRefusedUrl: () => {},
	withRefusedUrlContext: (_context, run) => run(),
	// Only the signal it is raced against tells one event's lookups from another's.
	assertSafeResolvedUserUrl: (url) => ({ lookup: url }),
	raceClientAbort: (work, signal, controller) =>
		raceClientAbort(
			work.lookup
				? oneByOne("tools", signal).then((isPublic) => {
						if (isPublic === false) {
							throw new Error(`${work.lookup} is not public`);
						}
					})
				: work,
			signal,
			controller,
		),
	shortid: () => String(++ids).padStart(16, "0"),
	logger: { error() {}, warn() {}, info() {}, debug() {} },
	authorizeAccount: async ({ match }) =>
		await ask("authorize", ...about(match)),
	availableCredits: async () => await ask("credits"),
	closeRealtimeSessionRecord: async (_id, status, reason, counters) => {
		trace.push([
			"finish",
			status,
			reason.toWellFormed(),
			counters.bytesIn,
			counters.bytesOut,
		]);
	},
	markRealtimeSessionUpstream: async (_id, upstream) => {
		trace.push(["mark", upstream.toWellFormed()]);
	},
	recordLiveUsage: async (row) => await ask("record", usageRow(row)),
	recordRealtimeResponse: async (row) =>
		await ask(
			"record",
			usageRow(row),
			...about(row.preflight.match),
			...(setting.transcribers ? [row.requestedModel] : []),
		),
	recordRealtimeTranscription: async (row) =>
		await ask(
			"record",
			usageRow(row),
			...about(row.transcription),
			...(setting.transcribers ? [row.requestedModel] : []),
		),
	findRealtimeTranscriptionMapping: (model, providerId) => {
		if (!setting.transcribers) {
			return setting.names.includes(model) ? setting.preflight.match : null;
		}
		const name = model.startsWith(`${providerId}/`)
			? model.slice(providerId.length + 1)
			: model;
		return (
			setting.transcribers.find(
				(match) => match.modelId === name || match.mapping.externalId === name,
			) ?? null
		);
	},
	discardUpstream: (socket) => {
		trace.push(["discard", socket.generation]);
		socket.readyState = 2;
	},
	maxMessageBytes: () =>
		Number(process.env.REALTIME_MAX_MESSAGE_BYTES) || 8 * 1024 * 1024,
	LEASE_HEARTBEAT_INTERVAL_MS: 30_000,
	releaseRealtimeLease: async () => {
		trace.push(["release"]);
	},
	renewRealtimeLease: async () => {
		trace.push(["renew"]);
	},
	getRealtimeCreditBalance: (organization) => new Decimal(organization.credits),
	logRealtimeTurnDenial: async ({ code, message }) => {
		trace.push(["deny", code, message]);
	},
	getRealtimeUpstreamModel: () => setting.upstreamModel,
};

Date.now = () => now;
const arm = (every) => (run, ms) => {
	const id = ++nextTimer;
	const timer = { id, run, at: now + ms, every: every ? ms : 0 };
	timers.set(id, timer);
	return timer;
};
globalThis.setTimeout = arm(false);
globalThis.setInterval = arm(true);
globalThis.clearTimeout = (timer) => timers.delete(timer?.id);
globalThis.clearInterval = globalThis.clearTimeout;

// The server only logs what a promise nobody waits for fails with.
process.on("unhandledRejection", () => {});

const { RealtimeProxySession } = await import(
	pathToFileURL(`${dist}/realtime/session.js`).href
);
const { GeminiRealtimeProxySession } = await import(
	pathToFileURL(`${dist}/realtime/gemini-session.js`).href
);
const { ElevenLabsRealtimeProxySession } = await import(
	pathToFileURL(`${dist}/realtime/elevenlabs-session.js`).href
);
const { LiveProxySession } = await import(
	pathToFileURL(`${dist}/realtime/live-session.js`).href
);
const { RealtimeConnectError } = await import(
	pathToFileURL(`${dist}/realtime/errors.js`).href
);
const { buildElevenLabsRealtimeQuery } = await import(
	pathToFileURL(`${dist}/realtime/elevenlabs.js`).href
);

class PaperSocket extends EventEmitter {
	readyState = 1;
	bufferedAmount = 0;
	paused = false;
	/** What the recording says about that. */
	noted = false;

	constructor(name, generation) {
		super();
		this.name = name;
		this.generation = generation;
	}

	#note(what, ...rest) {
		trace.push(
			this.name === "up"
				? [`up_${what}`, this.generation, ...rest]
				: [`client_${what}`, ...rest],
		);
	}

	send(text) {
		this.#note("send", text);
	}

	ping() {
		this.#note("ping");
	}

	pause() {
		this.paused = true;
	}

	resume() {
		this.paused = false;
	}

	close(code, reason) {
		if (this.readyState !== 1) {
			return;
		}
		// Like ws, whose close frame holds 123 bytes.
		if (reason !== undefined && Buffer.byteLength(reason) > 123) {
			throw new RangeError("too long");
		}
		this.readyState = 2;
		if (this.name === "up") {
			this.#note("close");
		} else {
			this.#note("close", code, reason.toWellFormed());
		}
	}

	terminate() {
		this.readyState = 2;
		this.#note("drop");
	}
}

export let setting;

/**
 * Opens a session. `answer(kind, value)`-like steps come in through `step`; the returned object says what is
 * waited for, so that a script can decide what happens next.
 */
export async function open(kind, options = {}) {
	setting = {
		names: ["scribe-x", "elevenlabs/scribe-x", "scribe_x_up"],
		upstreamModel: "upstream-model",
		usedMode: "credits",
		env: {},
		pinnedInstructions: null,
		pinnedVoice: null,
		query: "",
		authorizedAgo: 0,
		...options,
	};
	for (const name of Object.keys(process.env)) {
		if (name.startsWith("REALTIME_")) {
			delete process.env[name];
		}
	}
	Object.assign(process.env, setting.env);
	trace = [];
	asks = new Map();
	asked = 0;
	ids = 0;
	now = START;
	timers = new Map();
	const prices = {
		inputPrice: "0.0000005",
		cachedInputPrice: "0.000000125",
		inputAudioPrice: "0.000003",
		outputPrice: "0.000002",
		outputAudioPrice: "0.000012",
		...(kind === "scribe" && {
			inputPrice: "0",
			outputPrice: "0",
			inputAudioPrice: undefined,
			outputAudioPrice: undefined,
			cachedInputPrice: undefined,
			inputAudioHourPrice: "0.39",
		}),
		...(kind === "live" && {
			inputPrice: "0",
			outputPrice: "0",
			inputAudioHourPrice: "4.2",
			standbyAudioHourPrice: "0.6",
		}),
		...options.prices,
	};
	const providerId = { gemini: "google-ai-studio", scribe: "elevenlabs" };
	setting.preflight = {
		organization: { id: "org" },
		project: { organizationId: "org", id: "project" },
		usedMode: setting.usedMode,
		match: {
			modelId: "scribe-x",
			modelDef: { id: "scribe-x", aliases: ["scribe-alias"] },
			mapping: {
				providerId: providerId[kind] ?? "openai",
				externalId: "scribe_x_up",
				...prices,
			},
		},
	};
	if (setting.transcribers) {
		const entry = ({ model, up, region, prices: own, ...more }) => ({
			modelId: model,
			modelDef: { id: model },
			mapping: {
				providerId: setting.provider,
				externalId: up,
				region,
				...own,
				...more,
			},
		});
		setting.transcribers = setting.transcribers.map(entry);
		Object.assign(setting.preflight, {
			match:
				setting.own === undefined
					? entry({ realtime: true, ...setting.speaker })
					: setting.transcribers[setting.own],
			sessionType: setting.own === undefined ? "realtime" : "transcription",
			allowedTranscriptionModelIds: setting.allowed,
		});
	}
	const client = new PaperSocket("client");
	const ups = [];
	const connected = (socket) => {
		ups.push(socket);
		socket.generation = ups.length;
		return socket;
	};
	const shared = {
		clientSocket: client,
		preflight: setting.preflight,
		gatewayToken: "token",
		requestedModel: "asked-model",
		sessionRecordId: "record",
		lease: {},
		source: null,
		userAgent: undefined,
		onClosed: () => trace.push(["closed"]),
	};
	let session;
	if (kind === "scribe") {
		session = new ElevenLabsRealtimeProxySession({
			...shared,
			extensionQuery: buildElevenLabsRealtimeQuery(
				new URLSearchParams(setting.query),
			).query,
			connectUpstream: async (query) =>
				connected(await ask("connect", query.toString())),
		});
	} else if (kind === "live") {
		session = new LiveProxySession({
			...shared,
			upstreamSocket: connected(new PaperSocket("up")),
			authorizedAt: START - setting.authorizedAgo,
		});
	} else if (kind === "openai") {
		session = new RealtimeProxySession({
			...shared,
			upstreamSocket: connected(new PaperSocket("up")),
			allowedTranscription: setting.transcribers[setting.pinned] ?? null,
			pinnedInstructions: setting.pinnedInstructions,
			pinnedVoice: setting.pinnedVoice,
		});
	} else {
		session = new GeminiRealtimeProxySession({
			...shared,
			upstreamSocket: connected(new PaperSocket("up")),
			pinnedInstructions: setting.pinnedInstructions,
			pinnedVoice: setting.pinnedVoice,
		});
	}
	await flush();

	// Event ids count up for the whole process.
	let before = null;
	const steps = [];
	const settle = (step) => {
		// Whether a socket is read is written down once a step: nobody can see what happens in between.
		for (const socket of [client, ups.at(-1)]) {
			if (socket?.readyState === 1 && socket.paused !== socket.noted) {
				socket.noted = socket.paused;
				trace.push([`${socket.name}_${socket.paused ? "pause" : "resume"}`]);
			}
		}
		const did = trace.map((entry) =>
			entry.map((part) =>
				typeof part === "string"
					? part
							.replace(/event_lmg_(\d+)_(\d+)/g, (_all, at, count) => {
								before ??= Number(count) - 1;
								return `event_lmg_${at}_${count - before}`;
							})
							.replaceAll(/llmgw_\d{16}/g, "llmgw_#")
					: part,
			),
		);
		trace = [];
		steps.push([step, did]);
		return did;
	};
	settle(["open"]);

	const act = {
		client(text) {
			client.emit("message", Buffer.from(text), false);
		},
		client_binary(text) {
			client.emit("message", Buffer.from(text), true);
		},
		client_closing() {
			client.readyState = 2;
		},
		client_close() {
			client.readyState = 3;
			client.emit("close", 1005, Buffer.alloc(0));
		},
		client_pong() {
			client.emit("pong");
		},
		up(generation, text) {
			ups[generation - 1].emit("message", Buffer.from(text), false);
		},
		up_closing(generation) {
			ups[generation - 1].readyState = 2;
		},
		up_close(generation, code, reason) {
			ups[generation - 1].readyState = 3;
			ups[generation - 1].emit("close", code, Buffer.from(reason));
		},
		up_pong(generation) {
			ups[generation - 1].emit("pong");
		},
		/** Bytes that wait to be sent, to the client and to the newest upstream. */
		buffered(toClient, toUpstream) {
			client.bufferedAmount = toClient;
			if (ups.length > 0) {
				ups.at(-1).bufferedAmount = toUpstream;
			}
		},
		hang_up(code, reason) {
			session.close(code, reason);
		},
		answer(number, value) {
			const { kind: asking, resolve, reject } = asks.get(number);
			asks.delete(number);
			if (value === "throw") {
				reject(new Error("broken"));
				return;
			}
			const made = {
				authorize: () =>
					value.ok ? { ok: true, organization: value.organization } : value,
				credits: () => (value === null ? null : new Decimal(value)),
				rate: () => value,
				discount: () => ({ discount: value }),
				record: () => ({ inserted: value }),
				images: () => value,
				tools: () => value,
				connect: () => {
					if (value === true) {
						return new PaperSocket("up");
					}
					reject(new RealtimeConnectError(502, value.code, value.message));
				},
			};
			resolve(made[asking]());
		},
	};
	return {
		steps,
		client,
		ups,
		waiting: () =>
			[...asks].map(([number, { kind: about }]) => [number, about]),
		async step(name, ...args) {
			if (name === "wait") {
				const until = now + args[0];
				let lastOffset = -1;
				for (;;) {
					const due = [...timers.values()]
						.filter((timer) => timer.at <= until)
						.sort((a, b) => a.at - b.at || a.id - b.id)[0];
					if (!due) {
						break;
					}
					now = due.at;
					if (due.every > 0) {
						due.at += due.every;
					} else {
						timers.delete(due.id);
					}
					const before = trace.length;
					due.run();
					await flush();
					const offset = now - START;
					if (trace.length > before && offset !== lastOffset) {
						trace.splice(before, 0, ["at", offset]);
						lastOffset = offset;
					}
				}
				now = until;
			} else {
				act[name](...args);
				await flush();
			}
			return settle([name, ...args]);
		},
	};
}
