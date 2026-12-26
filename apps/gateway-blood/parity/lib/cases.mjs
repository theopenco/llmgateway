// What the files in corpus/ build cases with. `cases` holds them all, in the order they were added.
import { ordinary } from "./answers.mjs";
import { encodeRequest, HOST_HEADER } from "./client.mjs";
import { orgId, rotatingTenant, token } from "./seed.mjs";

export const cases = [];
const names = new Set();
let rotation = 0;

export const SYSTEM = { role: "system", content: "You are concise." };
export const HELLO = { role: "user", content: "Say hello in one sentence." };
export const CHAT = "/v1/chat/completions";

export const nextTenant = () => rotatingTenant(rotation++);

/** A message list that is one user message. */
export const say = (content) => ({ messages: [{ role: "user", content }] });

export const WEATHER = {
	type: "function",
	function: {
		name: "get_weather",
		description: "Weather for a city",
		parameters: {
			type: "object",
			properties: {
				city: { type: "string", description: "Its name" },
				days: { type: "integer", minimum: 1 },
			},
			required: ["city"],
			additionalProperties: false,
		},
	},
};
export const CLOCK = {
	type: "function",
	function: {
		name: "get_time",
		description: "The current time",
		parameters: { type: "object", properties: {} },
	},
};

/** Header list of an ordinary client. A value of `null` in `changes` removes that header. */
export function headersFor(tenant, body, changes = {}) {
	const base = {
		Host: HOST_HEADER,
		"User-Agent": "parity/1.0",
		Accept: "*/*",
		Authorization: `Bearer ${token(tenant)}`,
		...(body === undefined ? {} : { "Content-Type": "application/json" }),
		...changes,
	};
	const list = Object.entries(base).filter(([, value]) => value !== null);
	if (body !== undefined && !("Transfer-Encoding" in base)) {
		list.push(["Content-Length", String(Buffer.byteLength(body))]);
	}
	return list;
}

/** The builders with defaults of their own: `model`, and any option of a case, such as `env`. */
export function casesWith({ model, headers: always, ...defaults }) {
	function add(name, options) {
		if (names.has(name)) {
			throw new Error(`duplicate case ${name}`);
		}
		names.add(name);
		cases.push({ name, upstream: ordinary, ...defaults, ...options });
	}

	/** One request, one response. `body` may be an object, a string or a Buffer. */
	function call(
		name,
		{
			method = "POST",
			path = CHAT,
			body,
			headers = always,
			tenant,
			hangUpAfter,
			...rest
		},
	) {
		const owner = tenant ?? defaults.tenant ?? nextTenant();
		const payload =
			body === undefined || typeof body === "string" || Buffer.isBuffer(body)
				? body
				: JSON.stringify(body);
		const list = Array.isArray(headers)
			? headers
			: headersFor(owner, payload, { ...defaults.headers, ...headers });
		add(name, {
			tenant: owner,
			methods: [method],
			steps: [
				{
					write: encodeRequest({ method, path, headers: list, body: payload }),
				},
				hangUpAfter ? { hangUpAfter } : { expect: 1 },
			],
			...rest,
		});
	}

	/** A chat completion: `body` fields are merged over a minimal valid request. */
	function chat(name, body = {}, options = {}) {
		call(name, {
			body: { model, messages: [SYSTEM, HELLO], ...body },
			...options,
		});
	}

	/** The same chat completion, once plain and once streamed. */
	function both(name, body = {}, options = {}) {
		chat(`${name}`, body, options);
		chat(`${name}-stream`, { ...body, stream: true }, options);
	}

	return { add, call, chat, both };
}

// Redis, as it looks before a request that meets a limit ----------------------------------------

/** Fills a sorted set with entries that are `ageMs` old. */
export const fill = (key, count, ageMs) => async (redis) => {
	const now = Date.now();
	const entries = Array.from({ length: count }, (_, i) => [
		now - ageMs + i,
		`${now - ageMs + i}:parity-${i}`,
	]);
	await redis.zadd(key, ...entries.flat());
};
export const pathWindow = (tenant) =>
	`rate_limit:org_path:${orgId(tenant)}:chat_completions`;
export const inflight = (tenant) => `rate_limit:org_inflight:${orgId(tenant)}`;
