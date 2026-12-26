// The life of the process: when it says it is ready, what it answers while Postgres or Redis is away, and how it ends. Each
// case starts the TypeScript gateway and Blood anew, does the same to both and compares what was seen, in order.
//   PARITY_WORKTREE=… PARITY_SCRATCH=… PARITY_SLOT=… GATEWAY_BLOOD_BIN=… GATEWAY_CATALOGUE=… node parity/process.mjs [part of a name]
import { spawn } from "node:child_process";
import http from "node:http";
import { createRequire } from "node:module";
import net from "node:net";
import tls from "node:tls";

import { httpCases } from "./lib/raw.mjs";
import { certified } from "./lib/realtime-stage.mjs";
import { connectDatabase, orgId, SECRET, seed, token } from "./lib/seed.mjs";
import {
	connectRedis,
	portsOf,
	privateDatabase,
	WORKTREE,
} from "./lib/stack.mjs";

const { WebSocket, WebSocketServer } = createRequire(
	`${WORKTREE}/apps/gateway/package.json`,
)("ws");
const only = process.argv[2] ?? "";
const first = portsOf(0).redis.main - 521 + 940;
const PORTS = {
	...{
		redis: first,
		provider: first + 1,
		gateway: first + 2,
		metrics: first + 3,
	},
	...{ postgresDoor: first + 4, redisDoor: first + 5 },
};
const MODEL = "openai/gpt-4o-mini";
/** A client that has heard nothing for so long gives up. */
const PATIENCE_MS = 30_000;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** A wait that a request names, and never more than a minute. */
const waitOf = (named) => {
	const ms = Number(named);
	return ms > 0 && ms < 60_000 ? ms : 0;
};
const base = `http://127.0.0.1:${PORTS.provider}`;
const ENVIRONMENT = {
	NODE_ENV: "production",
	HOSTED: "true",
	CLIENT_IP_HEADER: "x-forwarded-for",
	GATEWAY_API_KEY_HASH_SECRET: SECRET,
	REDIS_HOST: "127.0.0.1",
	STORAGE_REDIS_HOST: "127.0.0.1",
	REDIS_PORT: String(PORTS.redisDoor),
	STORAGE_REDIS_PORT: String(PORTS.redisDoor),
	LOG_LEVEL: "fatal",
	TZ: "UTC",
	APP_VERSION: "v1.2.3",
	EXPLORATION_RATE: "0",
	// Without spans TypeScript looks for no Google project at its end, and does not fail for want of one.
	OTEL_SAMPLE_RATE: "0",
	OTEL_ERROR_SAMPLE_RATE: "0",
	ALLOW_INSECURE_PROVIDER_URLS: "true",
	LLM_OPENAI_API_KEY: "sk-one",
	LLM_OPENAI_BASE_URL: base,
	GATEWAY_PORT: String(PORTS.gateway),
	METRICS_PORT: String(PORTS.metrics),
};

/** The tools of the MCP server ask this same gateway. */
const ITSELF = { GATEWAY_BACKEND_URL: `http://127.0.0.1:${PORTS.gateway}` };

const started = [];
const failures = [];
/** How often the provider was asked for something. */
let calls = 0;
/** The last body it got. */
let lastAsked = "";
let clean = async () => {};

/** Does what a Postgres with TLS does before anything else: says yes to it, and speaks it from then on. */
const secured = (socket, { key, cert }) =>
	new Promise((resolve) => {
		socket.once("data", () => {
			socket.write("S");
			resolve(new tls.TLSSocket(socket, { isServer: true, key, cert }));
		});
		socket.on("error", () => {});
	});

/**
 * A way to a server that can fall silent, as a network that drops everything, or shut, as a server that is down. With
 * `papers`, a key and a certificate, it takes only those who speak TLS as with Postgres.
 */
function doorTo(port, target, papers) {
	const open = new Set();
	const door = { mode: "open" };
	const server = net.createServer(async (socket) => {
		const client =
			papers && door.mode === "open" ? await secured(socket, papers) : socket;
		if (door.mode === "broken") {
			client.once("data", () => client.resetAndDestroy());
			client.on("error", () => {});
			return;
		}
		const far = net.connect(target.port, target.hostname);
		const pair = { client, far };
		open.add(pair);
		for (const [from, to] of [
			[client, far],
			[far, client],
		]) {
			from.on("error", () => {});
			from.on("close", () => {
				to.destroy();
				open.delete(pair);
			});
			from.pipe(to);
		}
		if (door.mode === "silent") {
			far.pause();
			far.unpipe(client);
		}
	});
	server.listen(port, "127.0.0.1");
	door.set = async (mode) => {
		const wasShut = door.mode === "shut";
		door.mode = mode;
		if (mode === "shut") {
			server.close();
		} else if (wasShut) {
			await new Promise((resolve) => {
				server.listen(port, "127.0.0.1", resolve);
			});
		}
		for (const { client, far } of open) {
			if (mode === "shut" || mode === "broken") {
				client.destroy();
				far.destroy();
			} else if (mode === "silent") {
				far.unpipe(client);
				far.pause();
			} else {
				far.pipe(client);
			}
		}
	};
	return door;
}

const usage = { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 };
/** What an answer of a realtime session has used. */
const SPOKEN = {
	...{ total_tokens: 3000, input_tokens: 1000, output_tokens: 2000 },
	input_token_details: { text_tokens: 1000, audio_tokens: 0, cached_tokens: 0 },
	output_token_details: { text_tokens: 2000, audio_tokens: 0 },
};
const chunkOf = (delta, finish = null) =>
	`data: ${JSON.stringify({
		...{ id: "c1", object: "chat.completion.chunk", created: 1, model: "m" },
		choices: [{ index: 0, delta, finish_reason: finish }],
	})}\n\n`;

const json = (value) => ({
	type: "application/json",
	body: JSON.stringify(value),
});
/** The answers of the endpoints beside chats. */
const PAID = {
	"/v1/embeddings": json({
		...{
			object: "list",
			model: "m",
			usage: { prompt_tokens: 900, total_tokens: 900 },
		},
		data: [{ object: "embedding", index: 0, embedding: [0.25, 3] }],
	}),
	"/v1/moderations": json({
		id: "modr-1",
		model: "m",
		results: [{ flagged: false, categories: {}, category_scores: {} }],
	}),
	"/contents/generations/tasks": json({ id: "cgt-1" }),
	"/v1/audio/speech": {
		type: "audio/mpeg",
		body: Buffer.from([
			255,
			243,
			...Array.from({ length: 700 }, (_, i) => i % 256),
		]),
	},
};

/** "pieces N ms" sends N pieces, one every so many milliseconds; "after ms" thinks that long. */
function provider() {
	const seen = { left: 0 };
	const server = http.createServer((req, res) => {
		const parts = [];
		req.on("data", (part) => parts.push(part));
		req.on("end", () => {
			calls += 1;
			lastAsked = Buffer.concat(parts).toString("utf8");
			const body = JSON.parse(lastAsked);
			const paid = PAID[req.url];
			if (paid) {
				const [first, ms] = String(body.input ?? body.content?.[0]?.text).split(
					" ",
				);
				setTimeout(
					() => {
						res.writeHead(200, { "content-type": paid.type });
						res.end(paid.body);
					},
					first === "after" ? waitOf(ms) : 0,
				);
				return;
			}
			if (!body.messages) {
				res.writeHead(404, { "content-type": "application/json" });
				res.end(
					'{"error":{"message":"Nobody plays this","type":"invalid_request_error"}}',
				);
				return;
			}
			const [word, a, b] = String(body.messages.at(-1).content).split(" ");
			let isOver = false;
			res.on("finish", () => {
				isOver = true;
			});
			res.on("close", () => {
				seen.left += isOver ? 0 : 1;
			});
			if (body.stream) {
				res.writeHead(200, { "content-type": "text/event-stream" });
				let n = 0;
				const timer = setInterval(() => {
					if (n++ < Number(a)) {
						res.write(chunkOf({ content: `piece ${n} ` }));
						return;
					}
					clearInterval(timer);
					res.end(
						`${chunkOf({}, "stop")}data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [], usage })}\n\ndata: [DONE]\n\n`,
					);
				}, waitOf(b));
				res.on("close", () => clearInterval(timer));
				return;
			}
			const answer = {
				...{
					id: "c1",
					object: "chat.completion",
					created: 1,
					model: "m",
					usage,
				},
				choices: [
					{
						...{ index: 0, finish_reason: "stop" },
						message: { role: "assistant", content: "small" },
					},
				],
			};
			setTimeout(
				() => {
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify(answer));
				},
				word === "after" ? waitOf(a) : 0,
			);
		});
	});
	const sockets = new WebSocketServer({ noServer: true });
	server.on("upgrade", (req, socket, head) => {
		sockets.handleUpgrade(req, socket, head, (ws) => {
			const say = (event) => ws.send(JSON.stringify(event));
			ws.on("error", () => {});
			ws.on("message", (data) => {
				const event = JSON.parse(data.toString());
				if (event.type === "conversation.item.create") {
					say({
						type: "conversation.item.added",
						event_id: "ev_i",
						item: event.item,
					});
				}
				if (event.type === "response.create") {
					const answer = {
						object: "realtime.response",
						id: `resp_${(calls += 1)}`,
						output: [],
					};
					say({
						type: "response.created",
						event_id: "ev_c",
						response: { ...answer, status: "in_progress" },
					});
					say({
						type: "response.done",
						event_id: "ev_x",
						response: { ...answer, status: "completed", usage: SPOKEN },
					});
				}
			});
			say({
				...{ type: "session.created", event_id: "ev_s" },
				session: { type: "realtime", object: "realtime.session", id: "sess_1" },
			});
		});
	});
	server.listen(PORTS.provider, "127.0.0.1");
	seen.close = () => {
		server.close();
		server.closeAllConnections();
	};
	return seen;
}

/** One request on a connection of its own: its status and body, or why there is none. */
const ask = (
	path,
	{
		body,
		port = PORTS.gateway,
		method,
		tenant = "t01",
		patience = PATIENCE_MS,
		isKnown = Boolean(body),
		headers,
	} = {},
) =>
	new Promise((resolve) => {
		const request = http.request(
			{
				...{ host: "127.0.0.1", port, path, agent: false },
				method: method ?? (body ? "POST" : "GET"),
				headers: {
					"x-forwarded-for": "203.0.113.7",
					...(body && { "content-type": "application/json" }),
					...(isKnown && { authorization: `Bearer ${token(tenant)}` }),
					...headers,
				},
			},
			(res) => {
				let text = "";
				res.on("data", (part) => {
					text += part;
				});
				res.on("end", () =>
					resolve({
						status: res.statusCode,
						type: res.headers["content-type"],
						retryAfter: res.headers["retry-after"],
						headers: res.headers,
						text,
					}),
				);
				res.on("error", () =>
					resolve({ status: res.statusCode, text, isCut: true }),
				);
			},
		);
		request.setTimeout(patience, () => {
			resolve({ status: 0, text: "no answer" });
			request.destroy();
		});
		request.on("error", (error) =>
			resolve({
				status: 0,
				text: error.code === "ECONNREFUSED" ? "refused" : "hung up on",
			}),
		);
		request.end(body && JSON.stringify(body));
	});
const chat = (content, stream = false) => ({
	body: { model: MODEL, stream, messages: [{ role: "user", content }] },
});
const isChatting = async () =>
	(await ask("/v1/chat/completions", chat("small"))).status === 200;
const message = (content, stream = false) => ({
	body: {
		model: MODEL,
		stream,
		max_tokens: 9,
		messages: [{ role: "user", content }],
	},
});
const response = (input, more = {}) => ({
	body: { model: MODEL, input, ...more },
});

const tool = (content) => ({
	body: {
		...{ jsonrpc: "2.0", id: 1, method: "tools/call" },
		params: {
			name: "chat",
			arguments: { model: MODEL, messages: [{ role: "user", content }] },
		},
	},
});

/** One request to everything that wants a key, with or without a provider behind it. */
const guarded = (input) => {
	const of = (model, more) => ({ body: { model, ...more } });
	const get = { method: "GET" };
	const remove = { method: "DELETE" };
	const questions = [
		{ type: "predicate", name: "approved", instructions: "Approve?" },
	];
	const state = { approved: { type: "noul", instructions: "Approve?" } };
	const spoken = {
		body: {
			modelId: "gpt-4o-mini",
			prompt: [{ role: "user", content: [{ type: "text", text: input }] }],
		},
		headers: { "ai-language-model-id": "gpt-4o-mini" },
	};
	return [
		["/v1/chat/completions", chat(input)],
		["/v1/chat/completions", chat(input, true)],
		["/v1/responses", response(input, { store: false })],
		[
			"/v1/responses/compact",
			response([
				{ role: "user", content: [{ type: "input_text", text: input }] },
			]),
		],
		["/v1/messages", message(input)],
		["/v1/embeddings", of("text-embedding-3-small", { input })],
		["/v1/moderations", { body: { input } }],
		[
			"/v1/ocr",
			of("mistral-ocr-latest", {
				document: { type: "image_url", image_url: "https://example.com/a.png" },
			}),
		],
		[
			"/v1/rerank",
			of("qwen3-reranker-0.6b", { query: input, documents: ["Fixture"] }),
		],
		["/v1/search", of("perplexity-search", { query: input })],
		["/v1/images/generations", of("gpt-image-2", { prompt: input })],
		["/v1/audio/speech", of("tts-1", { input, voice: "alloy" })],
		["/v1/decisions", of("jev-1.13.0", { input, questions })],
		["/v1/systemone", of("jev-1.13.0", { state: input, questions: state })],
		[
			"/v1/realtime/client_secrets",
			{ body: { session: { type: "realtime", model: "gpt-realtime-mini" } } },
		],
		[
			"/v1/videos",
			of("atlascloud/kling-v3-0", {
				prompt: input,
				size: "1280x720",
				seconds: 5,
			}),
		],
		...[1, 2, 3, 4].map((version) => [
			`/v${version}/ai/language-model`,
			spoken,
		]),
		["/mcp", { body: { jsonrpc: "2.0", id: 1, method: "tools/list" } }],
		["/mcp", tool(input)],
		["/v1/files", get],
		["/v1/files/file-missing", get],
		["/v1/files/file-missing", remove],
		["/v1/files/file-missing/content", get],
		["/v1/batches", get],
		[
			"/v1/batches",
			{
				body: {
					input_file_id: "file-missing",
					endpoint: "/v1/chat/completions",
					completion_window: "24h",
				},
			},
		],
		["/v1/batches/batch_missing", get],
		["/v1/batches/batch_missing/cancel", { method: "POST" }],
		["/v1/responses/resp_missing", get],
		["/v1/responses/resp_missing", remove],
		["/v1/responses/resp_missing/input_items", get],
		["/v1/responses/resp_missing/cancel", { method: "POST" }],
		["/v1/conversations", { body: {} }],
		["/v1/conversations/conv_missing", get],
		["/v1/conversations/conv_missing", { body: { metadata: {} } }],
		["/v1/conversations/conv_missing", remove],
		["/v1/conversations/conv_missing/items", get],
		["/v1/conversations/conv_missing/items", { body: { items: [] } }],
		["/v1/conversations/conv_missing/items/msg_missing", get],
		["/v1/conversations/conv_missing/items/msg_missing", remove],
		["/v1/key", get],
		["/v1/credits", get],
		["/v1/models", get],
		["/v1/videos/video_missing", get],
		["/v1/videos/video_missing/content", get],
	];
};

/** Everything a caller can be charged for here, once with each of `words` and each time by a tenant of its own. */
async function paying(words) {
	const asked = words.flatMap((input) => [
		["/v1/embeddings", { body: { model: "text-embedding-3-small", input } }],
		["/v1/moderations", { body: { input } }],
		["/v1/audio/speech", { body: { model: "tts-1", input } }],
		["/v1/chat/completions", chat(input)],
		["/v1/messages", message(input)],
		["/v1/responses", response(input)],
		["/mcp", tool(input)],
	]);
	return await Promise.all(
		asked.map(async ([path, request], at) => {
			const { status, text, isCut } = await ask(path, {
				...request,
				tenant: `t${String(at + 2).padStart(2, "0")}`,
			});
			return `${path} ${JSON.stringify(words[Math.floor((at * words.length) / asked.length)])} ${status} ${isCut} ${status === 200 ? "" : text}`;
		}),
	);
}
/** The same, once the provider has been asked for all of it. */
async function begun(words) {
	const before = calls;
	const asked = paying(words);
	await until(() => calls >= before + 7 * words.length, 10_000);
	return { asked };
}

/** What Redis still holds of slots and money once the process has ended, and what was counted as spent. */
async function leftOver(redis, see) {
	for (const key of (await redis.keys("*")).sort()) {
		if (/^(spend_hold|video:submitting|rate_limit:org_inflight)/.test(key)) {
			see(`held ${key}`);
		}
		if (key.startsWith("spend_cap:")) {
			see(`spent ${key} ${Number(await redis.get(key)).toPrecision(9)}`);
		}
	}
}

/** A realtime session as far as its first event, or how it was refused. */
const talk = (tenant = "t01") =>
	new Promise((resolve) => {
		const socket = new WebSocket(
			`ws://127.0.0.1:${PORTS.gateway}/v1/realtime?model=gpt-realtime`,
			{
				headers: {
					Authorization: `Bearer ${token(tenant)}`,
					"x-forwarded-for": "203.0.113.7",
				},
			},
		);
		const session = { heard: [], socket };
		setTimeout(() => {
			if (session.heard.length === 0) {
				resolve({ refused: "no answer" });
				socket.terminate();
			}
		}, PATIENCE_MS).unref();
		session.ended = new Promise((ended) => {
			socket.on("close", (code, reason) => ended(`${code} ${reason}`));
		});
		socket.on("error", (error) => resolve({ refused: error.message }));
		socket.on("unexpected-response", (_, res) => {
			let text = "";
			res.on("data", (part) => (text += part));
			res.on("end", () => resolve({ refused: `${res.statusCode} ${text}` }));
		});
		socket.on("message", (data) => {
			const { type, error } = JSON.parse(data.toString());
			session.heard.push(
				error ? `${type} ${error.code} ${error.message}` : type,
			);
			resolve(session);
		});
	});

const until = async (condition, ms) => {
	const by = Date.now() + ms;
	while (Date.now() < by && !(await condition())) {
		await pause(25);
	}
	return await condition();
};

/**
 * Each case has `env` and a `run` that does things to a gateway and says with `see` what came of it. `at` rounds the time
 * since the signal to what both can keep on a busy machine.
 */
const CASES = {
	/** Postgres is silent when the process starts. */
	ready: {
		silent: "postgres",
		env: { DEEP_HEALTH_CHECK_TIMEOUT_MS: "700" },
		run: async ({ see, doors }) => {
			const look = async (when) => {
				for (const path of ["/", "/livez", "/readyz", "/health/deep"]) {
					const { status, type, text } = await ask(path);
					see(`${when} ${path} ${status} ${type} ${text}`);
				}
			};
			await look("before");
			await doors.postgres.set("open");
			see(
				`ready ${await until(async () => (await ask("/")).status === 200, 12_000)}`,
			);
			await look("after");
			await doors.postgres.set("silent");
			await doors.redis.set("shut");
			await look("away");
			await doors.redis.set("silent");
			await look("silent");
			await doors.postgres.set("open");
			await doors.redis.set("open");
			see(
				`well ${await until(async () => (await ask("/health/deep")).status === 200, 15_000)}`,
			);
			await look("again");
		},
	},
	/** Requests that need Redis and Postgres, while one of them is down and after it is back. */
	outage: {
		env: { REALTIME_INLINE: "true" },
		run: async ({ see, doors, redis }) => {
			const say = async (when) => {
				const { status, text, retryAfter } = await ask(
					"/v1/messages",
					message("small"),
				);
				see(
					`${when} message ${status} ${retryAfter} ${status === 200 ? "" : text}`,
				);
			};
			const look = async (when) => {
				await say(when);
				const session = await talk();
				session.socket?.close(1000);
				await session.ended;
				see(`${when} session ${session.refused ?? session.heard[0]}`);
			};
			const isWell = async () =>
				(await ask("/v1/messages", message("small"))).status === 200;
			await look("warm");
			for (const mode of ["shut", "broken"]) {
				await doors.postgres.set(mode);
				await look(`warm, Postgres ${mode}`);
				await redis.flushall();
				// Until it is left alone.
				for (let i = 0; i < 6; i++) {
					await say(`cold, Postgres ${mode}`);
				}
				await look(`still, Postgres ${mode}`);
				await doors.postgres.set("open");
				see(`well ${await until(isWell, 20_000)}`);
				await look("again");
			}
			await doors.redis.set("shut");
			await pause(1_000);
			await doors.redis.set("open");
			see(`well ${await until(isWell, 20_000)}`);
			await look("at last");
		},
	},
	/** Chats while Postgres is down: from the cache, from the last copy, with neither, and after it is back. */
	"chat-postgres": {
		run: async ({ see, doors, redis }) => {
			const say = async (when) => {
				for (const stream of [false, true]) {
					const { status, text, retryAfter } = await ask(
						"/v1/chat/completions",
						chat("small", stream),
					);
					see(
						`${when} ${stream ? "stream" : "whole"} ${status} ${retryAfter} ${status === 200 ? "" : text}`,
					);
				}
			};
			await say("warm");
			for (const mode of ["shut", "broken"]) {
				await doors.postgres.set(mode);
				await say(`warm, Postgres ${mode}`);
				for (const key of await redis.keys("drizzle:*")) {
					await redis.del(key);
				}
				await say(`from copies, Postgres ${mode}`);
				await redis.flushall();
				// Until it is left alone.
				for (let i = 0; i < 6; i++) {
					await say(`cold, Postgres ${mode}`);
				}
				await doors.postgres.set("open");
				see(`well ${await until(isChatting, 20_000)}`);
				await say("again");
			}
		},
	},
	/** Postgres is down, and of all it said only whether the key's creator may use the project is forgotten: nobody is let in. */
	"unreadable-access": {
		env: { ...ITSELF, REALTIME_INLINE: "true" },
		run: async ({ see, doors, redis }) => {
			const look = async (when) => {
				for (const [path, request] of guarded("small")) {
					const { status, text, retryAfter } = await ask(path, {
						...request,
						isKnown: true,
					});
					see(
						`${when} ${request.method ?? "POST"} ${path} ${status} ${retryAfter} ${status === 503 ? text : ""}`,
					);
				}
			};
			await look("warm");
			await doors.postgres.set("shut");
			for (const table of [
				"user_organization",
				"user_project",
				"organization_team",
				"organization_team_project",
			]) {
				for (const list of [
					`swr:v2:tables:${table}`,
					`drizzle:table_keys:${table}`,
				]) {
					for (const key of await redis.smembers(list)) {
						await redis.del(key);
					}
				}
			}
			await look("unreadable");
			await doors.postgres.set("open");
			see(`well ${await until(isChatting, 20_000)}`);
		},
	},
	/** A session begins with what earlier ones were about, but only as long as Postgres itself confirms the developer's access. */
	"unconfirmed-sharing": {
		env: { NODE_ENV: "development" },
		run: async ({ see, doors }) => {
			const tools = [
				{
					type: "function",
					function: {
						name: "Edit",
						description: "Edit a file",
						parameters: { type: "object", properties: {} },
					},
				},
			];
			const say = async (
				when,
				session,
				agent = "codex_cli_rs/0.50.0 (Mac OS 15.0; arm64)",
			) => {
				const { status, headers, text } = await ask("/v1/chat/completions", {
					body: { ...chat(`Fix ${session}`).body, tools },
					tenant: "sharing_all",
					headers: { "user-agent": agent, "x-session-id": session },
				});
				await pause(500);
				const told = lastAsked.includes("<shared_sessions>")
					? "with the others"
					: "alone";
				see(
					`${when} ${status} ${headers?.["x-llmgateway-shared-sessions"]} ${told} ${status === 200 ? "" : text}`,
				);
			};
			await say("the first", "first", "claude-cli/2.1.3 (external, cli)");
			await say("another", "second");
			await doors.postgres.set("shut");
			await say("one that began before, Postgres shut", "second");
			await say("a new one, Postgres shut", "third");
			await doors.postgres.set("open");
			see(`well ${await until(isChatting, 20_000)}`);
			await say("the new one again", "third");
		},
	},
	/** Chats while Redis is down for longer than anybody waits for it, and the moment it is back. */
	"chat-redis": {
		run: async ({ see, doors, redis }) => {
			const say = async (when, stream = true) => {
				const { status, text } = await ask(
					"/v1/chat/completions",
					chat("small", stream),
				);
				see(`${when} ${status} ${status === 200 ? "" : text}`);
			};
			await say("warm");
			await doors.redis.set("shut");
			const waiting = say("asked while it was away for a moment");
			await pause(1_500);
			await doors.redis.set("open");
			await waiting;
			await doors.redis.set("shut");
			// In TypeScript each command waits up to 42 seconds, which adds up to more than 400. Blood serves the request.
			const { status, text } = await ask("/v1/chat/completions", {
				...chat("small"),
				patience: 60_000,
			});
			if (process.env.SHOW) {
				console.log(`  while it is away: ${status || "no answer"}`);
			}
			see(
				`while it is away ${status === 200 || status === 0 ? "served or waiting" : `${status} ${text}`}`,
			);
			await doors.redis.set("open");
			see(`well ${await until(isChatting, 20_000)}`);
			await pause(2_000);
			await redis.del("log_queue_production");
			await say("at last");
			await say("at last, whole", false);
		},
	},
	/** Four fifths of the time for a request are no whole number, which Node.js takes for no timer. */
	"odd-timeout": {
		env: { GATEWAY_TIMEOUT_MS: "20001" },
		run: async ({ see }) => {
			for (const stream of [false, true]) {
				const { status, text } = await ask(
					"/v1/chat/completions",
					chat("small", stream),
				);
				see(`chat ${status} ${status === 200 ? "" : text}`);
			}
		},
	},
	/** Redis takes everything and says nothing. */
	"chat-redis-silent": {
		run: async ({ see, doors, redis }) => {
			const say = async (when, stream) => {
				const { status, text } = await ask(
					"/v1/chat/completions",
					chat("small", stream),
				);
				see(`${when} ${status} ${status === 200 ? "" : text}`);
			};
			await say("warm", true);
			await doors.redis.set("silent");
			// TypeScript waits for as long as it lasts. Blood gives up after ten seconds.
			const { status, text } = await ask("/v1/chat/completions", {
				...chat("small"),
				patience: 60_000,
			});
			if (process.env.SHOW) {
				console.log(`  while it is silent: ${status || "no answer"}`);
			}
			see(
				`while it is silent ${status === 200 || status === 0 ? "served or waiting" : `${status} ${text}`}`,
			);
			await doors.redis.set("open");
			see(`well ${await until(isChatting, 60_000)}`);
			await pause(2_000);
			await redis.del("log_queue_production");
			await say("at last", true);
			await say("at last, whole", false);
		},
	},
	/** The first requests that find nothing in the caches after Postgres went away. */
	...Object.fromEntries(
		["shut", "broken"].flatMap((mode) =>
			[
				["chat", "/v1/chat/completions", chat("small")],
				["stream", "/v1/chat/completions", chat("small", true)],
				["message", "/v1/messages", message("small")],
				[
					"embedding",
					"/v1/embeddings",
					{ body: { model: "openai/text-embedding-3-small", input: "x" } },
				],
			].map(([what, path, options]) => [
				`cold-${mode}-${what}`,
				{
					run: async ({ see, doors, redis }) => {
						await isChatting();
						await doors.postgres.set(mode);
						await redis.flushall();
						for (let i = 0; i < 3; i++) {
							const { status, text, retryAfter } = await ask(path, options);
							see(`${i} ${status} ${retryAfter} ${text}`);
						}
						await doors.postgres.set("open");
						see(`well ${await until(isChatting, 20_000)}`);
					},
				},
			]),
		),
	),
	/** A Postgres that speaks TLS, with a certificate of an authority only `sslrootcert` knows, of another one, or for another host. */
	...Object.fromEntries(
		Object.entries({
			"postgres-tls": { mode: "verify-full" },
			"postgres-tls-required": { mode: "require" },
			"postgres-tls-authority": { mode: "verify-ca" },
			"postgres-tls-strangers": { mode: "verify-full", trustsOthers: true },
			"postgres-tls-name": { mode: "verify-full", name: "other.test" },
		}).map(([name, secure]) => [
			name,
			{
				secure,
				run: async ({ see }) => {
					const { status, text } = await ask("/");
					see(`/ ${status} ${text}`);
					for (const stream of [false, true]) {
						const answer = await ask(
							"/v1/chat/completions",
							chat("small", stream),
						);
						see(
							`chat ${answer.status} ${answer.status === 200 ? "" : answer.text}`,
						);
					}
				},
			},
		]),
	),
	/** The MCP server and its OAuth endpoints, while Postgres or Redis is down and after it is back. */
	"mcp-outage": {
		env: {
			MCP_GATEWAY_URL: undefined,
			GATEWAY_BACKEND_URL: `http://127.0.0.1:${PORTS.gateway}`,
		},
		run: async ({ see, doors, redis }) => {
			const say = async (when, what, path, body) => {
				const { status, text, retryAfter } = await ask(path, { body });
				see(
					`${when} ${what} ${status} ${retryAfter} ${status === 201 ? "" : text}`,
				);
			};
			const call = (method, params) => ({
				jsonrpc: "2.0",
				id: 1,
				method,
				params,
			});
			const tool = call("tools/call", {
				name: "chat",
				arguments: {
					model: MODEL,
					messages: [{ role: "user", content: "small" }],
				},
			});
			const look = async (when) => {
				await say(when, "ping", "/mcp", call("ping"));
				await say(when, "chat", "/mcp", tool);
				await say(when, "register", "/oauth/register", {
					redirect_uris: ["https://client.example/back"],
				});
			};
			const isWell = async () => {
				const { status, text } = await ask("/mcp", { body: tool });
				return status === 200 && !text.includes("isError");
			};
			await look("warm");
			for (const mode of ["shut", "broken"]) {
				await doors.postgres.set(mode);
				await look(`warm, Postgres ${mode}`);
				await redis.flushall();
				// Until it is left alone.
				for (let i = 0; i < 6; i++) {
					await say(`cold, Postgres ${mode}`, "ping", "/mcp", call("ping"));
				}
				await look(`still, Postgres ${mode}`);
				await doors.postgres.set("open");
				see(`well ${await until(isWell, 20_000)}`);
				await look("again");
			}
			await doors.redis.set("shut");
			await pause(1_000);
			await doors.redis.set("open");
			see(`well ${await until(isWell, 20_000)}`);
			await look("at last");
		},
	},
	/** The port of the metrics serves nothing else, and other ports no metrics. */
	metrics: {
		run: async ({ see }) => {
			await ask("/v1/chat/completions", chat("small"));
			for (const [path, method] of [
				["/metrics", "GET"],
				["/metrics", "POST"],
				["/", "GET"],
			]) {
				const { status, type, text } = await ask(path, {
					port: PORTS.metrics,
					method,
				});
				see(
					`${method} ${path} ${status} ${type} ${status === 200 ? "" : text}`,
				);
				// What Node.js says about itself has no counterpart, nor has what TypeScript hands to Blood.
				for (const line of text
					.split("\n")
					.filter((line) =>
						/^# TYPE (?!nodejs_|process_|gateway_blood_)/.test(line),
					)
					.sort()) {
					see(line);
				}
			}
			see(`outside ${(await ask("/metrics")).status}`);
		},
	},
	/** A session that goes on: everybody else is served meanwhile. Then it is hung up on, and the door closes. */
	session: {
		env: {
			REALTIME_INLINE: "true",
			REALTIME_SHUTDOWN_GRACE_PERIOD_MS: "4000",
			SHUTDOWN_GRACE_PERIOD_MS: "15000",
		},
		run: async ({ see, stop, at }) => {
			const session = await talk();
			const stream = ask("/v1/chat/completions", chat("pieces 90 100", true));
			await pause(300);
			stop();
			await pause(500);
			for (const path of ["/", "/livez"]) {
				see(`meanwhile ${path} ${(await ask(path)).status}`);
			}
			see(
				`meanwhile chat ${(await ask("/v1/chat/completions", chat("small"))).status}`,
			);
			see(`meanwhile session ${(await talk()).refused}`);
			session.socket.send(
				JSON.stringify({
					type: "conversation.item.create",
					item: {
						type: "message",
						role: "user",
						content: [{ type: "input_text", text: "hi" }],
					},
				}),
			);
			see(
				`heard ${await until(() => session.heard.includes("conversation.item.added"), 2_000)}`,
			);
			see(`session ended ${await session.ended} ${at(4_000)}`);
			await until(async () => (await ask("/livez")).status === 0, 8_000);
			see(`door closed ${at(6_000)}`);
			const { status, text, isCut } = await stream;
			see(
				`stream ${status} ${text.split("piece").length - 1} ${text.endsWith("[DONE]\n\n")} ${isCut}`,
			);
		},
	},
	/** The session ends by itself, so the door closes at once. */
	farewell: {
		env: { REALTIME_INLINE: "true" },
		run: async ({ see, stop, at }) => {
			const session = await talk();
			stop();
			await pause(700);
			// Asking twice changes nothing.
			stop();
			see(`meanwhile ${(await ask("/livez")).status}`);
			session.socket.close(1000);
			await until(async () => (await ask("/livez")).status === 0, 8_000);
			see(`door closed ${at(1_000)}`);
		},
	},
	/** The same for a request that waits for Postgres. */
	silence: {
		env: {
			SHUTDOWN_GRACE_PERIOD_MS: "2000",
			DEEP_HEALTH_CHECK_TIMEOUT_MS: "6000",
		},
		run: async ({ see, stop, at, doors }) => {
			await doors.postgres.set("silent");
			const health = ask("/health/deep");
			await pause(400);
			stop();
			const { status, text } = await health;
			see(`health ${status} ${text} ${at(2_000)}`);
			await doors.postgres.set("open");
		},
	},
	/** Two requests at once with credits for one of them: the second one is refused, whatever it asks for. */
	"credits-for-one": {
		env: { ...ITSELF, GATEWAY_SPEND_HOLD_MODE: "enforce" },
		run: async ({ see, redis }) => {
			const tenant = "lowcredits";
			const held = `spend_hold:${orgId(tenant)}`;
			const isHeld = async () => (await redis.exists(held)) === 1;
			for (const [name, path, request] of [
				["chat", "/v1/chat/completions", chat],
				["message", "/v1/messages", message],
				["response", "/v1/responses", response],
				["tool", "/mcp", tool],
			]) {
				const first = ask(path, { ...request("after 3000"), tenant });
				see(`${name} is held ${await until(isHeld, 2_900)}`);
				for (const [other, way, again] of [
					["chat", "/v1/chat/completions", chat],
					[name, path, request],
				]) {
					const { status, retryAfter, text } = await ask(way, {
						...again("small"),
						tenant,
					});
					see(
						`${other} beside a ${name} ${status} ${retryAfter} ${status === 200 && !text.includes("isError") ? "" : text.replaceAll(/req_\w+/g, "ID")}`,
					);
				}
				see(`${name} ${(await first).status}`);
				see(
					`${name} is given back ${await until(async () => !(await isHeld()), 3_000)}`,
				);
			}
			return async () => await leftOver(redis, see);
		},
	},
	/** The same for videos, whose jobs go on holding what they will cost once the request is over, and what else their payer asks for. */
	"videos-for-one": {
		env: {
			...{
				GATEWAY_SPEND_HOLD_MODE: "enforce",
				LLM_BYTEDANCE_API_KEY: "bd-one",
				LLM_BYTEDANCE_BASE_URL: base,
			},
			// The usual limit of one video at a time would refuse the second one before its price is looked at.
			...Object.fromEntries(
				[0, 1, 2, 3, 4, 5].map((tier) => [
					`GATEWAY_SPEND_TIER_${tier}_VIDEO_INFLIGHT_LIMIT`,
					"9",
				]),
			),
		},
		run: async ({ see, redis, db }) => {
			const video = (prompt) => ({
				body: { model: "seedance-2-0", prompt, seconds: 8 },
			});
			const say = async (when, path, request, tenant) => {
				const { status, retryAfter, text } = await ask(path, {
					...request,
					tenant,
				});
				see(
					`${tenant} ${when} ${status} ${retryAfter} ${status === 200 ? "" : text.replaceAll(/req_\w+/g, "ID")}`,
				);
			};
			const held = async (when) => {
				for (const key of (await redis.keys("*"))
					.filter((key) => /^(spend_hold|video:submitting)/.test(key))
					.sort()) {
					const kept =
						(await redis.type(key)) === "hash"
							? await redis.hlen(key)
							: await redis.get(key);
					// The hold of a chat that has just been answered may go while they are read.
					if (kept) {
						see(`${when} ${key} ${kept}`);
					}
				}
			};
			for (const [tenant, table, column, id] of [
				["t01", "organization", "credits", orgId("t01")],
				["guest_paying", "wallet", "balance", "parity-wallet-guest_paying"],
			]) {
				const { rows } = await db.query(
					`select ${column} as had from ${table} where id = $1`,
					[id],
				);
				await db.query(`update ${table} set ${column} = '1.21' where id = $1`, [
					id,
				]);
				try {
					const before = calls;
					const first = ask("/v1/videos", { ...video("after 6000"), tenant });
					see(`${tenant} is made ${await until(() => calls > before, 5_000)}`);
					await held("meanwhile");
					await say("video beside it", "/v1/videos", video("small"), tenant);
					await say(
						"chat beside it",
						"/v1/chat/completions",
						chat("small"),
						tenant,
					);
					await held("still");
					see(`${tenant} video ${(await first).status}`);
					await held("after it");
					await say("video after it", "/v1/videos", video("small"), tenant);
					await say(
						"chat after it",
						"/v1/chat/completions",
						chat("small"),
						tenant,
					);
					const made = await db.query(
						"select upstream_create_response->>'llmgateway_reserved_spend_usd' as usd, end_customer_wallet_id as wallet from video_job where organization_id = $1",
						[orgId(tenant)],
					);
					see(`${tenant} jobs ${JSON.stringify(made.rows)}`);
				} finally {
					await db.query(`update ${table} set ${column} = $2 where id = $1`, [
						id,
						rows[0].had,
					]);
					await db.query("delete from video_job where organization_id = $1", [
						orgId(tenant),
					]);
				}
			}
			return async () => await leftOver(redis, see);
		},
	},
	/** Two sessions of an organization that can pay for one answer: once that is written down, the other one gets none. */
	"sessions-for-one": {
		env: { REALTIME_INLINE: "true" },
		run: async ({ see, redis, db }) => {
			const tenant = "lowcredits";
			const sessions = {
				first: await talk(tenant),
				second: await talk(tenant),
			};
			const want = async (name) => {
				const { socket, heard, refused } = sessions[name];
				if (refused) {
					see(`${name} ${refused}`);
					return;
				}
				const from = heard.length;
				socket.send(JSON.stringify({ type: "response.create" }));
				await until(
					() => /response\.done|error/.test(heard.slice(from).join()),
					5_000,
				);
				see(`${name} ${heard.slice(from).join()}`);
			};
			await want("first");
			// What sessions have cost is looked up every two seconds.
			await pause(2_500);
			await want("second");
			await want("first");
			sessions.third = await talk(tenant);
			await want("third");
			for (const { socket } of Object.values(sessions)) {
				socket?.close(1000);
			}
			return async () => {
				const { rows } = await db.query(
					"select billing_cost::text, used_mode, prompt_tokens, completion_tokens, has_error from log where organization_id = $1 and realtime_session_id is not null order by created_at",
					[orgId(tenant)],
				);
				see(`rows ${JSON.stringify(rows)}`);
				await db.query(
					"delete from log where organization_id = $1 and realtime_session_id is not null",
					[orgId(tenant)],
				);
				await leftOver(redis, see);
			};
		},
	},
	/** Endpoints beside chats when the process is told to stop: what is charged, and that nothing stays held. */
	"bills-at-the-end": {
		env: { ...ITSELF, SHUTDOWN_GRACE_PERIOD_MS: "4000" },
		run: async ({ see, stop, redis }) => {
			const { asked } = await begun(["after 1500", "after 9000"]);
			stop();
			for (const line of await asked) {
				// Both connections of a tool are cut at once, that of its client and that to the chat: either may be first.
				if (!line.startsWith('/mcp "after 9000"')) {
					see(line);
				}
			}
			return async () => await leftOver(redis, see);
		},
	},
	/** The same while Redis is down when the provider answers, and back a little later. */
	"bills-without-redis": {
		env: ITSELF,
		run: async ({ see, doors, redis }) => {
			await paying(["small"]);
			const { asked } = await begun(["after 4000"]);
			await doors.redis.set("shut");
			await pause(5_000);
			await doors.redis.set("open");
			for (const line of await asked) {
				see(line);
			}
			await pause(3_000);
			return async () => await leftOver(redis, see);
		},
	},
	/** The same with Postgres down from the call to the provider on. */
	"bills-without-postgres": {
		env: ITSELF,
		run: async ({ see, doors, redis }) => {
			await paying(["small"]);
			const { asked } = await begun(["after 4000"]);
			await doors.postgres.set("shut");
			for (const line of await asked) {
				see(line);
			}
			await doors.postgres.set("open");
			return async () => await leftOver(redis, see);
		},
	},
	/** Whoever is not done when the time is over loses the connection. What was begun is logged all the same. */
	grace: {
		env: { SHUTDOWN_GRACE_PERIOD_MS: "3000" },
		run: async ({ see, stop, at, redis }) => {
			await ask("/v1/chat/completions", chat("small"));
			await ask("/v1/messages", message("small"));
			await ask("/v1/responses", response("small"));
			const heard = {};
			const cut = async (name, asked) => {
				const { status, isCut, text } = await asked;
				heard[name] =
					`${name} ${status} ${isCut ?? /"content":"\w+"|hung up on/.exec(text)?.[0]} ${at(name === "quick" ? 1_100 : 3_000)}`;
			};
			const queued = await ask(
				"/v1/responses",
				response("after 9000", { background: true }),
			);
			const { id, status } = JSON.parse(queued.text);
			see(`background ${queued.status} ${status}`);
			// Each for a tenant of its own, or their limits would turn some away.
			const all = [
				cut(
					"message",
					ask("/v1/messages", { ...message("after 5000"), tenant: "t02" }),
				),
				cut(
					"message stream",
					ask("/v1/messages", {
						...message("pieces 60 100", true),
						tenant: "t03",
					}),
				),
				cut(
					"response stream",
					ask("/v1/responses", {
						...response("pieces 60 100", { stream: true }),
						tenant: "t04",
					}),
				),
				cut(
					"stream",
					ask("/v1/chat/completions", {
						...chat("pieces 200 100", true),
						tenant: "t05",
					}),
				),
				cut(
					"answer",
					ask("/v1/chat/completions", { ...chat("after 5000"), tenant: "t06" }),
				),
				cut(
					"quick",
					ask("/v1/chat/completions", { ...chat("after 1500"), tenant: "t07" }),
				),
			];
			await pause(400);
			stop();
			await Promise.all(all);
			for (const name of Object.keys(heard).sort()) {
				see(heard[name]);
			}
			return async () => {
				for (const key of (await redis.keys(`*${id}*`)).sort()) {
					const kept =
						(await redis.type(key)) === "string" ? await redis.get(key) : "";
					see(
						`kept ${key.replaceAll(id, "ID")} ${/"status":"\w+"/.exec(kept)?.[0]} ${/"error":\{[^}]*\}/.exec(kept)?.[0]}`,
					);
				}
			};
		},
	},
	/** Strangers who send slowly, take nothing or send without end, more of them than there are threads: others are served. */
	crowd: {
		env: { GATEWAY_DESK_THREADS: "4" },
		run: async ({ see }) => {
			const look = async (when) => {
				const { status, text } = await ask("/v1/messages", message("small"));
				see(`${when} ${status} ${status === 200 ? "" : text}`);
			};
			const among = async (when, wait, bytes) => {
				const crowd = Array.from({ length: 12 }, () => {
					const socket = net.connect(PORTS.gateway, "127.0.0.1", () =>
						socket.write(bytes),
					);
					socket.on("error", () => {});
					return socket.pause();
				});
				await pause(wait);
				await look(when);
				for (const socket of crowd) {
					socket.destroy();
				}
				await pause(500);
			};
			const head = (more) =>
				`POST /v1/messages HTTP/1.1\r\nHost: a\r\ncontent-type: application/json\r\n${more}\r\n\r\n`;
			await look("alone");
			await among("slow bodies", 1_000, `${head("content-length: 1000")}{`);
			await among(
				"slow chunks",
				1_000,
				`${head("transfer-encoding: chunked")}1\r\n{\r\n`,
			);
			await among(
				"slow bodies with a key",
				7_000,
				`${head(`content-length: 90000\r\nauthorization: Bearer ${token("t01")}`).replace("/v1/messages", "/v1/conversations")}{${" ".repeat(70_000)}`,
			);
			await among(
				"unread answers",
				5_000,
				"GET /v1/models HTTP/1.1\r\nHost: a\r\n\r\n".repeat(5),
			);
			await look("alone again");
		},
	},
	/** More large chats at once than an organization may have, and none gets to its end: the others hear so before they have sent all. */
	uploads: {
		run: async ({ see }) => {
			const heard = [];
			const head = `POST /v1/chat/completions HTTP/1.1\r\nHost: a\r\nx-forwarded-for: 203.0.113.7\r\ncontent-type: application/json\r\nauthorization: Bearer ${token("t01")}\r\ncontent-length: 90000000\r\n\r\n`;
			const crowd = Array.from({ length: 12 }, (_, at) => {
				heard[at] = "";
				const socket = net.connect(PORTS.gateway, "127.0.0.1", () =>
					socket.write(`${head}{${" ".repeat(200_000)}`),
				);
				socket.on("error", () => {});
				return socket.on("data", (data) => (heard[at] += data));
			});
			await pause(4_000);
			for (const text of heard
				.map(
					(text) =>
						`${text.split("\r\n")[0]} ${/"message":"[^"]*"/.exec(text)?.[0]}`,
				)
				.sort()) {
				see(text);
			}
			for (const socket of crowd) {
				socket.destroy();
			}
			await pause(1_000);
			const { status } = await ask("/v1/chat/completions", {
				model: MODEL,
				max_tokens: 9,
				messages: [{ role: "user", content: "small" }],
			});
			see(`once they are gone ${status}`);
		},
	},
	/** Bodies of every size and speed, with and without a key, whole and cut off. */
	bodies: {
		run: async ({ see }) => {
			const key = `authorization: Bearer ${token("t01")}\r\n`;
			const body = (n) =>
				JSON.stringify({
					model: MODEL,
					max_tokens: 9,
					messages: [{ role: "user", content: `small ${"a".repeat(n)}` }],
				});
			const chunked = (text) =>
				`${text
					.match(/[^]{1,1000}/g)
					.map((part) => `${part.length.toString(16)}\r\n${part}\r\n`)
					.join("")}0\r\n\r\n`;
			const say = (name, path, more, text, isWhole = true) =>
				new Promise((resolve) => {
					let heard = "";
					let timer;
					const socket = net.connect(PORTS.gateway, "127.0.0.1");
					const done = () => {
						clearTimeout(timer);
						socket.off("close", done);
						socket.destroy();
						see(
							`${name} ${[...heard.matchAll(/HTTP\/1\.1 \d+/g)].join(" ")} ${/"message":"[^"]*"/.exec(heard)?.[0]}`,
						);
						resolve();
					};
					socket.on("data", (data) => {
						heard += data;
						clearTimeout(timer);
						timer = setTimeout(done, 1_500);
					});
					timer = setTimeout(done, PATIENCE_MS);
					socket.on("error", () => {});
					socket.on("close", done);
					socket.on("connect", async () => {
						socket.write(
							`POST ${path} HTTP/1.1\r\nHost: a\r\nx-forwarded-for: 203.0.113.7\r\ncontent-type: application/json\r\n${more}\r\n`,
						);
						for (const part of text.match(/[^]{1,60000}/g)) {
							await pause(20);
							socket.write(part);
						}
						if (!isWhole) {
							socket.end();
						}
					});
				});
			for (const path of ["/v1/chat/completions", "/v1/messages"]) {
				for (const [size, n] of [
					["small", 40_000],
					["large", 300_000],
					["large", 300_000],
				]) {
					const length = `content-length: ${body(n).length}\r\n`;
					const name = `${path} ${size}`;
					await say(name, path, `${key}${length}`, body(n));
					await say(
						`${name}, expected`,
						path,
						`${key}${length}expect: 100-continue\r\n`,
						body(n),
					);
					await say(
						`${name}, chunks`,
						path,
						`${key}transfer-encoding: chunked\r\n`,
						chunked(body(n)),
					);
					await say(`${name}, no key`, path, length, body(n));
					await say(
						`${name}, chunks, no key`,
						path,
						"transfer-encoding: chunked\r\n",
						chunked(body(n)),
					);
					await say(
						`${name}, cut off`,
						path,
						`${key}content-length: ${n + 9_000}\r\n`,
						body(n),
						false,
					);
					await say(
						`${name}, broken chunk`,
						path,
						`${key}transfer-encoding: chunked\r\n`,
						`${chunked(body(n)).slice(0, -5)}zz\r\n`,
					);
				}
				for (const [name, more] of [
					["a key", key],
					["no key", ""],
				]) {
					await say(
						`${path} of 2 GB, ${name}`,
						path,
						`${more}content-length: 2000000000\r\n`,
						body(9),
					);
					await say(
						`${path} of 2^64, ${name}`,
						path,
						`${more}content-length: 18446744073709551615\r\n`,
						body(9),
					);
				}
			}
			const length = `${key}content-length: ${body(9).length}\r\n`;
			for (const path of [
				"/v1/%63hat/completions",
				"/v1/x/../chat/completions",
				"/v1/chat/completions?a=%00",
				"/v1/chat/completions?a=b",
			]) {
				await say(path, path, length, body(9));
			}
		},
	},
};

Object.assign(
	CASES,
	httpCases(PORTS.gateway, ["t01", "t02", "t03", "t04"].map(token)),
);

const SHOWN = [
	"cost",
	"finishReason",
	"unifiedFinishReason",
	"canceled",
	"hasError",
	"streamed",
	"content",
];

async function play({ env = {}, silent, secure, run }, side, url, redis, db) {
	const lines = [];
	const see = (line) => {
		lines.push(line);
		if (process.env.SHOW) {
			console.log(
				`  ${side === 0 ? "TypeScript" : "Blood     "} ${line.slice(0, 300)}`,
			);
		}
	};
	const target = new URL(url);
	const pair = secure && certified(secure.name, "pki-postgres");
	const doors = {
		postgres: doorTo(
			PORTS.postgresDoor,
			{ hostname: target.hostname, port: target.port },
			pair,
		),
		redis: doorTo(PORTS.redisDoor, {
			hostname: "127.0.0.1",
			port: PORTS.redis,
		}),
	};
	if (silent) {
		doors[silent].set("silent");
	}
	await redis.flushall();
	const near = new URL(url);
	near.port = String(PORTS.postgresDoor);
	if (secure) {
		near.hostname = "localhost";
		near.searchParams.set("sslmode", secure.mode);
		near.searchParams.set(
			"sslrootcert",
			secure.trustsOthers
				? certified("localhost", "pki-others").authority
				: pair.authority,
		);
	}
	const [command, args] =
		side === 0
			? [process.execPath, [`${WORKTREE}/apps/gateway/dist/serve.js`]]
			: [process.env.GATEWAY_BLOOD_BIN, []];
	const child = spawn(command, args, {
		env: { ...process.env, ...ENVIRONMENT, DATABASE_URL: near.href, ...env },
		stdio: ["ignore", "pipe", "pipe"],
	});
	started.push(child);
	let notes = "";
	for (const stream of [child.stdout, child.stderr]) {
		stream.on("data", (data) => {
			notes += data;
		});
	}
	const ended = new Promise((resolve) => {
		child.on("exit", (code, signal) => resolve(signal ?? code));
	});
	let stopped = 0;
	try {
		await until(async () => (await ask("/livez")).status === 200, 60_000);
		if (!silent) {
			await until(async () => (await ask("/")).status === 200, 15_000);
		}
		const afterwards = await run({
			...{ see, doors, redis, db },
			stop: () => {
				stopped ||= performance.now();
				child.kill("SIGTERM");
			},
			at: (wanted) => {
				const ms = performance.now() - stopped;
				return ms > wanted - 300 && ms < wanted + 1_800
					? `after ${wanted} ms`
					: `after ${Math.round(ms)} ms, not ${wanted}`;
			},
		});
		if (!stopped) {
			child.kill("SIGTERM");
		}
		see(
			`exit ${await Promise.race([ended, pause(20_000).then(() => "never")])}`,
		);
		await afterwards?.();
		const rows = (await redis.lrange("log_queue_production", 0, -1)).map(
			(row) => JSON.parse(row),
		);
		for (const row of rows) {
			// How many pieces of a stream have come by the time it is cut is chance, and with it what they cost.
			if (row.canceled && row.streamed) {
				row.cost = row.cost > 0 ? "something" : row.cost;
			}
		}
		for (const row of rows
			.map((row) =>
				SHOWN.map(
					(name) =>
						`${name}=${String(row[name]).slice(0, name === "content" ? 5 : 40)}`,
				).join(" "),
			)
			.sort()) {
			see(`row ${row}`);
		}
	} finally {
		child.kill("SIGKILL");
		await doors.postgres.set("shut");
		await doors.redis.set("shut");
	}
	return { lines, notes };
}

async function main() {
	const { url, lock } = await privateDatabase(9);
	const db = await connectDatabase(url);
	clean = async () => {
		await db.end().catch(() => {});
		await lock.query(
			`drop database if exists ${new URL(url).pathname.slice(1)} with (force)`,
		);
		await lock.end();
	};
	await seed(db, 1, { isPrivate: true });
	const server = spawn(
		"redis-server",
		[
			"--port",
			String(PORTS.redis),
			"--bind",
			"127.0.0.1",
			"--save",
			"",
			"--appendonly",
			"no",
		],
		{ stdio: "ignore" },
	);
	started.push(server);
	const redis = connectRedis(PORTS.redis);
	await until(
		() =>
			redis.ping().then(
				() => true,
				() => false,
			),
		5_000,
	);
	const far = provider();
	for (const [name, item] of Object.entries(CASES)) {
		if (!name.includes(only)) {
			continue;
		}
		const [ts, own] = [
			await play(item, 0, url, redis, db),
			await play(item, 1, url, redis, db),
		];
		const isSame = ts.lines.join("\n") === own.lines.join("\n");
		console.log(`${isSame ? "same     " : "DIFFERENT"} ${name}`);
		if (!isSame) {
			failures.push(name);
		}
		if (!isSame || process.env.SHOW) {
			for (let i = 0; i < Math.max(ts.lines.length, own.lines.length); i++) {
				const isLike = ts.lines[i] === own.lines[i];
				console.log(
					isLike
						? `  both       ${ts.lines[i].slice(0, 300)}`
						: `  TypeScript ${String(ts.lines[i]).slice(0, 600)}\n  Blood      ${String(own.lines[i]).slice(0, 600)}`,
				);
			}
			if (!isSame) {
				console.log(`${ts.notes.slice(-1_500)}\n${own.notes.slice(-1_500)}`);
			}
		}
	}
	far.close();
	redis.disconnect();
}

try {
	await main();
} catch (error) {
	failures.push("harness");
	console.error(error);
} finally {
	for (const child of started) {
		child.kill("SIGKILL");
	}
	await clean();
}
process.exit(failures.length > 0 ? 1 : 0);
