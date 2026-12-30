// The compiled /v1/messages route with a scripted /v1/chat/completions behind it. Without an API key it
// looks nothing up, so neither Postgres nor Redis is asked for anything.
import { createHash } from "node:crypto";

const { WT } = process.env;
const dist = `${WT}/apps/gateway/dist`;
const { Hono } = await import(
	`${WT}/apps/gateway/node_modules/hono/dist/index.js`
);

export const { app } = await import(`${dist}/app.js`);
export const { anthropic } = await import(`${dist}/anthropic/anthropic.js`);
const { renderGatewayError } = await import(`${dist}/lib/error-response.js`);

let inner;
app.request = async (path, init) => await inner(path, init);

const route = new Hono();
route.route("/v1/messages", anthropic);
route.onError((error, c) => {
	if (typeof error.status === "number") {
		return renderGatewayError(c, error.status, error.message);
	}
	return renderGatewayError(c, 500, `unhandled: ${error.message}`);
});

/** Random ids, numbered in the order they appear. `src/messages_tests.blood` does the same. */
export function numbered(text) {
	const seen = new Map();
	return text.replace(
		/(srvtoolu_)[0-9a-f]{32}|([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})/g,
		(found) => {
			if (!seen.has(found)) {
				seen.set(found, seen.size + 1);
			}
			return `${found.startsWith("srvtoolu_") ? "srvtoolu_" : ""}<id ${seen.get(found)}>`;
		},
	);
}

/**
 * One request. `answer` makes the answer of the chat, whose request is in the result.
 */
export async function ask(body, headers, answer) {
	let sent;
	inner = async (path, init) => {
		const given = Object.entries(init.headers)
			.map(([name, value]) => [
				name.toLowerCase(),
				// The token is drawn when the process starts.
				name === "x-internal-api-origin" ? value.replace(/^.*:/, "") : value,
			])
			.sort(([a], [b]) => (a < b ? -1 : 1));
		sent = { path, method: init.method, headers: given, body: init.body };
		return await answer(init);
	};
	const response = await route.request("/v1/messages", {
		method: "POST",
		headers: { "content-type": "application/json", ...headers },
		body,
	});
	const text = await response.text();
	return {
		sent,
		status: response.status,
		headers: Object.fromEntries(response.headers),
		text,
	};
}

export const digest = (text) =>
	createHash("sha256").update(text).digest("hex").slice(0, 16);

/** How many times more random cases than are kept, to look for what the kept ones miss. */
export const MORE = Number(process.env.MORE ?? 1);

/** A small generator of numbers, so that a run can be repeated. */
export function dice(seed) {
	let state = seed >>> 0;
	const next = () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	return {
		next,
		below: (n) => Math.floor(next() * n),
		one: (items) => items[Math.floor(next() * items.length)],
		chance: (share) => next() < share,
	};
}
