// How much memory a gateway takes while it is busy, and whether it gives that back: bodies of 8 to 60 MB, a few at a time
// (`--of big`), or small requests to every endpoint (`--of small`), and then a while of quiet.
// Usage: PARITY_SLOT=7 CHECK_PORTS=22100 bash apps/gateway-blood/dev/check.sh memory [--of big|small] [--gateway blood|ts]
//        [--minutes 10] [--clients 4] [--quiet 120] [--kinds chat,messages] [--seed 1]
import { randomBytes } from "node:crypto";
import http from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

import { token } from "../../parity/lib/seed.mjs";
import { chanceOf, nameOf } from "./chaos-all/chance.mjs";
import { startProvider } from "./chaos-all/provider.mjs";
import {
	database,
	gateway as startGateway,
	PORTS,
	redisAt,
} from "./chaos-all/stage.mjs";
import { TENANTS, trafficOf } from "./chaos-all/traffic.mjs";

const { values } = parseArgs({
	options: {
		of: { type: "string", default: "big" },
		gateway: { type: "string", default: "blood" },
		minutes: { type: "string", default: "10" },
		clients: { type: "string" },
		quiet: { type: "string", default: "120" },
		kinds: { type: "string" },
		seed: { type: "string", default: "1" },
	},
});
const isBig = values.of === "big";
const chance = chanceOf(Number(values.seed));
const { int, pick } = chance;
const only = values.kinds?.split(",");
const small = trafficOf(chance, only);
const tenants = Object.keys(TENANTS);

// Log rows hold the pictures of their requests, and nobody books them here: without this Redis takes all memory there is.
const bounded = ["--maxmemory", "1gb", "--maxmemory-policy", "allkeys-lru"];
const redis = redisAt(PORTS.redis, bounded);
redisAt(PORTS.storage, bounded);
setInterval(() => {
	const queues = redis.ask("keys", "log_queue*").split("\n").filter(Boolean);
	if (queues.length) {
		redis.ask("del", ...queues);
	}
}, 250).unref();
const db = await database();
await startProvider(PORTS.provider, chance, () => {}, { isHealthy: true });
const gateway = await startGateway(values.gateway, db.url, {
	IMAGE_SIZE_LIMIT_FREE_MB: "100",
	IMAGE_SIZE_LIMIT_PRO_MB: "100",
	AI_TIMEOUT_MS: "60000",
	AI_STREAMING_TIMEOUT_MS: "60000",
	// macOS keeps gigabytes of large blocks that were freed for the next ones, which says nothing about the gateway.
	MallocLargeCache: "0",
});

// Requests of many megabytes ---------------------------------------------------------------------------

const MB = 1024 * 1024;
/** Bytes that begin like a PNG. What comes behind the picture is nobody's business. */
const noise = Buffer.concat([
	Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
		"base64",
	),
	randomBytes(45 * MB),
]);
const picture = (bytes) =>
	noise.subarray(0, bytes - (bytes % 3)).toString("base64");
let asked = 0;
const FORMS = {
	chat: [
		"/v1/chat/completions",
		(pictures, text) => ({
			model: "openai/gpt-4o-mini",
			stream: chance.chance(0.5),
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text },
						...pictures.map((data) => ({
							type: "image_url",
							image_url: { url: `data:image/png;base64,${data}` },
						})),
					],
				},
			],
		}),
	],
	messages: [
		"/v1/messages",
		(pictures, text) => ({
			model: "openai/gpt-4o-mini",
			max_tokens: 100,
			stream: chance.chance(0.5),
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text },
						...pictures.map((data) => ({
							type: "image",
							source: { type: "base64", media_type: "image/png", data },
						})),
					],
				},
			],
		}),
	],
	responses: [
		"/v1/responses",
		(pictures, text) => ({
			model: "openai/gpt-4o-mini",
			stream: chance.chance(0.5),
			input: [
				{
					role: "user",
					content: [
						{ type: "input_text", text },
						...pictures.map((data) => ({
							type: "input_image",
							image_url: `data:image/png;base64,${data}`,
						})),
					],
				},
			],
		}),
	],
	uploads: ["/v1/audio/transcriptions"],
	edits: ["/v1/images/edits"],
};
function big() {
	const kind = pick(
		Object.keys(FORMS).filter((name) => !only || only.includes(name)),
	);
	const [path, build] = FORMS[kind];
	const total = (8 + int(52)) * MB;
	const name = nameOf(++asked);
	const headers = {
		"x-forwarded-for": "203.0.113.7",
		authorization: `Bearer ${token(pick(tenants))}`,
	};
	if (build) {
		const count = 1 + int(4);
		const pictures = Array.from({ length: count }, () =>
			picture(Math.floor((total * 3) / 4 / count)),
		);
		return {
			kind,
			method: "POST",
			path,
			headers: { ...headers, "content-type": "application/json" },
			body: Buffer.from(JSON.stringify(build(pictures, name))),
		};
	}
	const isEdit = kind === "edits";
	const size = isEdit ? Math.min(total, 20 * MB) : Math.min(total, 24 * MB);
	const line = (field, more = "") =>
		`------big\r\ncontent-disposition: form-data; name="${field}"${more}\r\n\r\n`;
	const body = Buffer.concat([
		Buffer.from(
			`${line("model")}${isEdit ? "openai/gpt-image-2.6-flare" : "groq/whisper-large-v3-turbo"}\r\n${isEdit ? `${line("prompt")}${name}\r\n` : ""}`,
		),
		Buffer.from(
			line(
				isEdit ? "image" : "file",
				`; filename="a"\r\ncontent-type: ${isEdit ? "image/png" : "audio/mpeg"}`,
			),
		),
		noise.subarray(0, size),
		Buffer.from("\r\n------big--\r\n"),
	]);
	return {
		kind,
		method: "POST",
		path,
		headers: {
			...headers,
			"content-type": "multipart/form-data; boundary=----big",
		},
		body,
	};
}

// ------------------------------------------------------------------------------------------------------

const statuses = {};
const agent = new http.Agent({ keepAlive: true });
const ask = ({ kind, method, path, headers, body }) =>
	new Promise((done) => {
		const request = http.request(
			{
				agent,
				host: "127.0.0.1",
				port: PORTS.gateway,
				method,
				path,
				headers: {
					...headers,
					...(body.length && { "content-length": body.length }),
				},
			},
			(response) => {
				response.on("data", () => {});
				response.on("close", () => done(response.statusCode));
			},
		);
		request.on("error", () => done(0));
		request.end(body);
	}).then((status) => {
		const of = (statuses[kind] ??= {});
		of[status] = (of[status] ?? 0) + 1;
	});

const seconds = Number(values.minutes) * 60;
const began = Date.now();
const since = () => Math.round((Date.now() - began) / 1000);
const points = [];
const look = () => points.push([since(), gateway.memory()]);
look();
let isOver = false;
/** Tells the middle and the highest value of each twelfth of the run as it ends. */
const part = seconds / 12;
let told = 0;
function tell() {
	if (since() < (told + 1) * part) {
		return;
	}
	const found = points
		.filter(([at]) => at >= told * part && at < (told + 1) * part)
		.map(([, mb]) => mb)
		.sort((a, b) => a - b);
	console.log(
		`${String(Math.round(told * part)).padStart(5)} s: middle ${found[found.length >> 1]} MB, most ${found.at(-1)} MB`,
	);
	told++;
}
const watching = (async () => {
	while (!isOver && !gateway.child.end) {
		await sleep(isBig ? 1000 : 5000);
		look();
		tell();
	}
})();
await Promise.all(
	Array.from(
		{ length: Number(values.clients ?? (isBig ? 4 : 24)) },
		async () => {
			while (since() < seconds && !gateway.child.end) {
				await ask(isBig ? big() : small.any());
			}
		},
	),
);
agent.destroy();
await sleep(Number(values.quiet) * 1000);
isOver = true;
await watching;

const after = points.filter(([at]) => at > seconds);
console.log(
	`at first ${points[0][1]} MB, most ${Math.max(...points.map(([, mb]) => mb))} MB, after 10 s of quiet ${after.find(([at]) => at >= seconds + 10)?.[1]} MB, in the end ${points.at(-1)[1]} MB`,
);
console.log(statuses);
console.log(
	gateway.child.end
		? `the gateway died: ${JSON.stringify(gateway.child.end)}`
		: `threads ${gateway.threads()}`,
);
const isAlive = !gateway.child.end;
gateway.child.kill("SIGTERM");
await Promise.race([gateway.child.ended, sleep(20_000)]);
await db.drop();
process.exit(isAlive ? 0 : 1);
