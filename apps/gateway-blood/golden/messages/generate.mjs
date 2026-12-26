// Records what the compiled /v1/messages does: the chat it makes of a request, the refusals, and what it makes of
// answers and streams of that chat. Run through generate.sh.
import { writeFileSync } from "node:fs";

import { cases as answers } from "./answers.mjs";
import { cases as requests } from "./requests.mjs";
import { ask, numbered } from "./route.mjs";
import { cases as streams } from "./streams.mjs";

const { TESTDATA } = process.env;
// Vite, tsc and the tests read these; tabs would only make them longer.
const save = (name, data) =>
	writeFileSync(`${TESTDATA}/${name}.json`, `${JSON.stringify(data)}\n`);

const json = (body, status = 200, headers = {}) =>
	new Response(typeof body === "string" ? body : JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", ...headers },
	});

/** Long texts that many cases share are stored once, as `<<n>>`. */
function shared(cases, fields) {
	const uses = new Map();
	const cut = (text) =>
		text.split(
			/(?=\{"type":|\{"role":|\{"name":|event: |data: |,"choices":|,"usage":|,"delta":)/,
		);
	for (const item of cases) {
		for (const field of fields) {
			for (const piece of cut(item[field] ?? "")) {
				uses.set(piece, (uses.get(piece) ?? 0) + 1);
			}
		}
	}
	const pieces = [...uses]
		.filter(([piece, times]) => times > 1 && piece.length > 12)
		.map(([piece]) => piece);
	const places = new Map(pieces.map((piece, at) => [piece, at]));
	return {
		pieces,
		cases: cases.map((item) => ({
			...item,
			...Object.fromEntries(
				fields
					.filter((field) => item[field] !== undefined)
					.map((field) => [
						field,
						cut(item[field]).map((piece) => places.get(piece) ?? piece),
					]),
			),
		})),
	};
}

const asked = [];
for (const { name, body, headers } of requests()) {
	const { sent, status, text } = await ask(body, headers, () => json("{}"));
	if (!sent) {
		asked.push({ name, body, headers, status, answer: text });
		continue;
	}
	asked.push({
		name,
		body,
		headers,
		// The id is a new one unless the client gave it.
		sentHeaders: sent.headers.filter(
			([key]) => key !== "x-request-id" || "x-request-id" in headers,
		),
		sent: numbered(sent.body),
	});
}
save("messages-requests", shared(asked, ["body", "answer", "sent"]));

const plain = JSON.stringify({
	model: "asked",
	max_tokens: 5,
	messages: [{ role: "user", content: "a" }],
});
const answered = [];
for (const { name, body, status, headers } of answers()) {
	const got = await ask(plain, {}, () => json(body, status, headers));
	const { "x-request-id": _id, ...kept } = got.headers;
	answered.push({
		name,
		given: typeof body === "string" ? body : JSON.stringify(body),
		givenStatus: status ?? 200,
		givenHeaders: headers ?? {},
		status: got.status,
		headers: kept,
		answer: numbered(got.text),
	});
}
save("messages-answers", shared(answered, ["given", "answer"]));

const streamed = [];
for (const { name, text, status, headers } of streams()) {
	const got = await ask(plain.replace("{", '{"stream":true,'), {}, () =>
		status
			? json(text, status, headers)
			: new Response(text, {
					headers: { "content-type": "text/event-stream", ...headers },
				}),
	);
	const { "x-request-id": _id, ...kept } = got.headers;
	streamed.push({
		name,
		given: text,
		...(status && { givenStatus: status }),
		status: got.status,
		headers: kept,
		answer: numbered(got.text),
	});
}
save("messages-streams", shared(streamed, ["given", "answer"]));

console.log({
	requests: asked.length,
	refused: asked.filter(({ answer }) => answer).length,
	answers: answered.length,
	streams: streamed.length,
});
process.exit(0);
