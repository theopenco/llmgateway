// What clients ask, of every endpoint. A request is { kind, method, path, headers, body, names }: `names` are those its
// answer may carry. What an answer brought that later requests can use is kept in `kept`, by tenant.
import { Buffer } from "node:buffer";
import { gzipSync } from "node:zlib";

import { CHAIN_TENANTS } from "../../../parity/lib/chains-seed.mjs";
import { tenantOf } from "../../../parity/lib/mix-seed.mjs";
import { FOUR, textRoutes } from "../../../parity/lib/providers.mjs";
import { SPONSOR_SECRET, token } from "../../../parity/lib/seed.mjs";
import { nameOf } from "./chance.mjs";

const PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const PLAIN = 80;
const VIDEO_NAMES = 900_000_000;
const CHAT = "openai/gpt-4o-mini";
const IMAGE = "openai/gpt-image-2.6-flare";
const NANO = "google-ai-studio/gemini-3-pro-image";
const JSON_TYPE = { "content-type": "application/json" };

/** Customers with nothing special, whom an admin has vouched for: their pictures are not judged first. */
export const TENANTS = Object.fromEntries(
	Array.from({ length: PLAIN }, (_, index) => [
		`chaos${index}`,
		{ org: { trust_tier_override: 4 }, prompts: CHAIN_TENANTS.prompts.prompts },
	]),
);
const plainTenants = Object.keys(TENANTS);
export const videoOf = (tenant) => ({
	id: `chaosvideo${tenant.slice(5).padStart(10, "0")}`,
	upstreamId: `q${VIDEO_NAMES + Number(tenant.slice(5))}`,
	name: nameOf(VIDEO_NAMES + Number(tenant.slice(5))),
});

/** Chats with features of an organization or a request. */
const FEATURES = [
	["smart", { model: "smart" }],
	["route", { model: "dynamic/by-order" }],
	["detour", { model: "dynamic/own-priced" }],
	["custom", { model: "acme/priced" }],
	[
		"prompt",
		{ prompt: { id: "greeting", variables: { name: "Ada foo", n: 1.5 } } },
	],
	["filter", {}],
	["flagged", {}, "classify:harmful"],
	["guarded", {}, "Say foo."],
	["stopped", {}, "Say foo."],
	["policy", {}],
	["devpass", {}],
	["chatplan", {}],
	["guest", {}],
	["sponsored", {}, "", { "x-onboarding-sponsor": SPONSOR_SECRET }],
	[
		"coding",
		{},
		"",
		{
			"user-agent": "codex_cli_rs/0.50.0 (Mac OS 15.0; arm64)",
			"x-session-id": "session-1",
		},
	],
	["cached", {}],
	["limited", {}],
	["budgeted", {}],
	["overspent", {}],
].map(([name, body, says = "", headers = {}]) => ({
	tenant: tenantOf([name]).tenant,
	body,
	says,
	headers,
}));

export function trafficOf(chance, only) {
	const { int, pick, rnd } = chance;
	const maybe = (p, value) => (chance.chance(p) ? value : {});
	let asked = 0;
	const kept = new Map(
		plainTenants.map((name) => [
			name,
			{ responses: [], conversations: [], files: [], batches: [], clients: [] },
		]),
	);
	const keep = (tenant, list, value) => {
		const all = kept.get(tenant)[list];
		all.push(value);
		if (all.length > 20) {
			all.shift();
		}
	};
	const known = (tenant, list) =>
		kept.get(tenant)[list].length ? pick(kept.get(tenant)[list]) : undefined;
	const newName = () => nameOf(++asked);
	const picture = () =>
		`data:image/png;base64,${chance.chance(0.05) ? Buffer.concat([Buffer.from(PNG, "base64"), Buffer.alloc(int(3_000_000), 7)]).toString("base64") : PNG}`;
	const headersFor = (tenant, more) => ({
		"x-forwarded-for": "203.0.113.7",
		authorization: `Bearer ${token(tenant)}`,
		...maybe(0.04, { "x-request-id": "mine" }),
		...more,
	});
	const post = (kind, tenant, path, body, names, more = {}) => {
		const text = JSON.stringify(body);
		const isPacked = chance.chance(0.03);
		return {
			kind,
			tenant,
			method: "POST",
			path,
			headers: headersFor(tenant, {
				...JSON_TYPE,
				...(isPacked && { "content-encoding": "gzip" }),
				...more,
			}),
			body: isPacked ? gzipSync(text) : Buffer.from(text),
			names,
		};
	};
	const get = (kind, tenant, path, names = [], method = "GET") => ({
		kind,
		tenant,
		method,
		path,
		headers: headersFor(tenant),
		body: Buffer.alloc(0),
		names,
	});
	const form = (kind, tenant, path, fields, names) => {
		const boundary = "----chaos";
		const parts = fields.flatMap(([field, value, filename, type]) => [
			Buffer.from(
				`--${boundary}\r\ncontent-disposition: form-data; name="${field}"${filename ? `; filename="${filename}"\r\ncontent-type: ${type}` : ""}\r\n\r\n`,
			),
			Buffer.from(value),
			Buffer.from("\r\n"),
		]);
		return {
			kind,
			tenant,
			method: "POST",
			path,
			headers: headersFor(tenant, {
				"content-type": `multipart/form-data; boundary=${boundary}`,
			}),
			body: Buffer.concat([...parts, Buffer.from(`--${boundary}--\r\n`)]),
			names,
		};
	};
	const someone = () => pick(plainTenants);
	const anyModel = () => {
		const { provider, model } = pick(textRoutes);
		return pick([
			CHAT,
			CHAT,
			FOUR.id,
			FOUR.id,
			"auto",
			`${provider}/${model.id}`,
		]);
	};
	const says = (name) =>
		`${pick(["Say it. ", "wörld ", "🩸 ", "s".repeat(int(3000)), ""])}${name}`;
	const streams = () => maybe(0.6, { stream: true });

	const chat = (name) => {
		const text = says(name);
		const content = chance.chance(0.1)
			? [
					{ type: "text", text },
					{
						type: "image_url",
						image_url: {
							url: chance.chance(0.4)
								? "https://pictures.example/a.png"
								: picture(),
						},
					},
				]
			: text;
		return {
			model: chance.chance(0.97)
				? anyModel()
				: pick(["nope", "openai/nope", 5, NANO]),
			messages: [
				...(chance.chance(0.3)
					? [{ role: "system", content: "Be brief." }]
					: []),
				{ role: "user", content },
			],
			...streams(),
			...maybe(0.1, { temperature: rnd() }),
			...maybe(0.05, { n: 2 }),
		};
	};
	const response = (name, more = {}) => ({
		model: anyModel(),
		input: chance.chance(0.5)
			? says(name)
			: [{ role: "user", content: [{ type: "input_text", text: says(name) }] }],
		...more,
	});
	const mcp = (tenant, method, params, names, isLegacy = chance.chance(0.3)) =>
		post(
			"mcp",
			tenant,
			"/mcp",
			{ jsonrpc: "2.0", id: 1, method, params },
			names,
			{
				accept: isLegacy
					? "application/json"
					: "application/json, text/event-stream",
				...(isLegacy && { "mcp-session-id": "s-1" }),
			},
		);

	/** How often each kind is asked for, and how. */
	const kinds = {
		chat: [
			14,
			(name, tenant) =>
				post("chat", tenant, "/v1/chat/completions", chat(name), [name]),
		],
		"chat with a feature": [
			8,
			(name) => {
				const feature = pick(FEATURES);
				const body = {
					model: FOUR.id,
					messages: [
						{ role: "user", content: `${feature.says} ${says(name)}` },
					],
					...streams(),
					...feature.body,
				};
				return post(
					`chat with a feature`,
					feature.tenant,
					"/v1/chat/completions",
					body,
					[name],
					feature.headers,
				);
			},
		],
		"chat that searches": [
			4,
			(name, tenant) =>
				post(
					"chat that searches",
					tenant,
					"/v1/chat/completions",
					{
						model: FOUR.id,
						messages: [{ role: "user", content: `search: ${name}` }],
						tools: [{ type: "web_search" }],
						...streams(),
					},
					[name],
				),
		],
		messages: [
			8,
			(name, tenant) =>
				post(
					"messages",
					tenant,
					"/v1/messages",
					{
						model: anyModel(),
						max_tokens: 200,
						messages: [{ role: "user", content: says(name) }],
						...streams(),
					},
					[name],
					{
						"anthropic-version": "2023-06-01",
					},
				),
		],
		responses: [
			8,
			(name, tenant) => {
				const before = chance.chance(0.4) && known(tenant, "responses");
				const talk =
					!before && chance.chance(0.2) && known(tenant, "conversations");
				const more = {
					...streams(),
					...(before && { previous_response_id: before.id }),
					...(talk && { conversation: talk.id }),
				};
				talk?.names?.push(name);
				return {
					...post("responses", tenant, "/v1/responses", response(name, more), [
						name,
					]),
					leaves: talk ? talk.names : [name, ...(before?.names ?? [])],
				};
			},
		],
		"responses read": [
			4,
			(name, tenant) => {
				const stored = known(tenant, "responses") ?? {
					id: "resp_none",
					names: [],
				};
				return pick([
					() =>
						get(
							"responses read",
							tenant,
							`/v1/responses/${stored.id}`,
							stored.names,
						),
					() =>
						get(
							"responses read",
							tenant,
							`/v1/responses/${stored.id}/input_items?limit=5`,
							stored.names,
						),
					() =>
						post(
							"responses read",
							tenant,
							`/v1/responses/${stored.id}/cancel`,
							{},
							stored.names,
						),
					() =>
						get(
							"responses read",
							tenant,
							`/v1/responses/${stored.id}`,
							[],
							chance.chance(0.2) ? "DELETE" : "HEAD",
						),
				])();
			},
		],
		conversations: [
			3,
			(name, tenant) => {
				const items = [{ type: "message", role: "user", content: name }];
				const talk = known(tenant, "conversations");
				talk?.names.push(name);
				return talk && chance.chance(0.6)
					? pick([
							() =>
								post(
									"conversations",
									tenant,
									`/v1/conversations/${talk.id}/items`,
									{ items },
									[name],
								),
							() =>
								get(
									"conversations",
									tenant,
									`/v1/conversations/${talk.id}`,
									talk.names,
								),
							() =>
								post(
									"conversations",
									tenant,
									`/v1/conversations/${talk.id}`,
									{ metadata: { a: name } },
									talk.names,
								),
						])()
					: post(
							"conversations",
							tenant,
							"/v1/conversations",
							{ items, metadata: { a: name } },
							[name],
						);
			},
		],
		embeddings: [
			5,
			(name, tenant) =>
				post(
					"embeddings",
					tenant,
					"/v1/embeddings",
					{
						model: "text-embedding-3-small",
						input: chance.chance(0.5) ? name : ["a", name],
					},
					[name],
				),
		],
		images: [
			4,
			(name, tenant) =>
				post(
					"images",
					tenant,
					"/v1/images/generations",
					{
						model: chance.chance(0.6) ? IMAGE : NANO,
						prompt: `A cat ${name}`,
						...maybe(0.2, { stream: true }),
					},
					[name],
				),
		],
		"image edits": [
			4,
			(name, tenant) =>
				chance.chance(0.5)
					? post(
							"image edits",
							tenant,
							"/v1/images/edits",
							{
								model: IMAGE,
								prompt: `Red ${name}`,
								images: [
									{
										image_url: chance.chance(0.3)
											? "https://pictures.example/b.png"
											: picture(),
									},
								],
							},
							[name],
						)
					: form(
							"image edits",
							tenant,
							"/v1/images/edits",
							[
								["model", IMAGE],
								["image", Buffer.from(PNG, "base64"), "a.png", "image/png"],
								["prompt", `Red ${name}`],
							],
							[name],
						),
		],
		speech: [
			4,
			(name, tenant) =>
				post(
					"speech",
					tenant,
					"/v1/audio/speech",
					{
						model: pick(["tts-1", "gpt-4o-mini-tts"]),
						voice: "alloy",
						input: `Hello ${name}`,
						...maybe(0.4, { model: "gpt-4o-mini-tts", stream_format: "sse" }),
					},
					[name],
				),
		],
		transcriptions: [
			4,
			(name, tenant) =>
				form(
					"transcriptions",
					tenant,
					"/v1/audio/transcriptions",
					[
						["model", "groq/whisper-large-v3-turbo"],
						[
							"file",
							Buffer.concat([
								Buffer.alloc(int(chance.chance(0.05) ? 4_000_000 : 5000), 1),
								Buffer.from(name),
							]),
							"a.mp3",
							"audio/mpeg",
						],
					],
					[name],
				),
		],
		moderations: [
			3,
			(name, tenant) =>
				post(
					"moderations",
					tenant,
					"/v1/moderations",
					{ input: `${pick(["", "classify:harmful "])}${name}` },
					[name],
				),
		],
		rerank: [
			3,
			(name, tenant) =>
				post(
					"rerank",
					tenant,
					"/v1/rerank",
					{
						model: "qwen3-reranker-0.6b",
						query: name,
						documents: ["Paris", "Berlin", name],
						return_documents: true,
					},
					[name],
				),
		],
		ocr: [
			3,
			(name, tenant) =>
				post(
					"ocr",
					tenant,
					"/v1/ocr",
					{
						model: "mistral-ocr-latest",
						document: {
							type: "document_url",
							document_url: `https://example.com/${name}.pdf`,
						},
					},
					[name],
				),
		],
		search: [
			3,
			(name, tenant) =>
				post("search", tenant, "/v1/search", { query: `news ${name}` }, [name]),
		],
		decisions: [
			3,
			(name, tenant) => {
				const choices = [{ value: name }, { value: "other" }];
				return post(
					"decisions",
					tenant,
					"/v1/decisions",
					{
						model: "typesafe/jev-latest",
						input: `Which? ${name}`,
						questions: [
							{ type: "choice", name: "q", instructions: "Which?", choices },
						],
					},
					[name],
				);
			},
		],
		files: [
			3,
			(name, tenant) => {
				const line = {
					custom_id: "a",
					method: "POST",
					url: "/v1/chat/completions",
					body: { model: CHAT, messages: [{ role: "user", content: name }] },
				};
				const file = known(tenant, "files");
				return file && chance.chance(0.5)
					? pick([
							() =>
								get(
									"files",
									tenant,
									`/v1/files/${file.id}/content`,
									file.names,
								),
							() => get("files", tenant, `/v1/files/${file.id}`),
							() => get("files", tenant, "/v1/files?limit=3"),
						])()
					: form(
							"files",
							tenant,
							"/v1/files",
							[
								["purpose", "batch"],
								[
									"file",
									`${JSON.stringify(line)}\n`.repeat(1 + int(200)),
									"requests.jsonl",
									"application/jsonl",
								],
							],
							[name],
						);
			},
		],
		batches: [
			2,
			(name, tenant) => {
				const file = known(tenant, "files");
				const batch = known(tenant, "batches");
				return batch && chance.chance(0.6)
					? pick([
							() => get("batches", tenant, `/v1/batches/${batch.id}`, [name]),
							() =>
								post(
									"batches",
									tenant,
									`/v1/batches/${batch.id}/cancel`,
									{},
									[],
								),
							() => get("batches", tenant, "/v1/batches?limit=2", []),
						])()
					: post(
							"batches",
							tenant,
							"/v1/batches",
							{
								input_file_id: file?.id ?? "file-none",
								endpoint: "/v1/chat/completions",
								completion_window: "24h",
							},
							[],
						);
			},
		],
		videos: [
			6,
			(name, tenant) => {
				const video = videoOf(tenant);
				return chance.chance(0.3)
					? post(
							"videos",
							tenant,
							"/v1/videos",
							{ model: "muse-video-2.0", prompt: name, seconds: 4 },
							[name],
						)
					: get(
							"videos",
							tenant,
							`/v1/videos/${video.id}${chance.chance(0.8) ? "/content" : ""}`,
							[video.name],
						);
			},
		],
		mcp: [
			5,
			(name, tenant) =>
				pick([
					() =>
						mcp(
							tenant,
							"tools/call",
							{
								name: "chat",
								arguments: {
									model: CHAT,
									messages: [{ role: "user", content: name }],
								},
							},
							[name],
						),
					() =>
						mcp(
							tenant,
							"tools/call",
							{
								name: "chat",
								arguments: {
									model: CHAT,
									messages: [{ role: "user", content: name }],
								},
							},
							[name],
						),
					() =>
						mcp(
							tenant,
							"tools/call",
							{
								name: "generate-image",
								arguments: { prompt: name, model: "gemini-3-pro-image" },
							},
							[name],
						),
					() =>
						mcp(
							tenant,
							"tools/call",
							{ name: "list-models", arguments: {} },
							[],
						),
					() =>
						mcp(tenant, "tools/call", { name: "get-usage", arguments: {} }, []),
					() => mcp(tenant, "tools/list", {}, []),
				])(),
		],
		oauth: [
			2,
			(name, tenant) =>
				pick([
					() => get("oauth", tenant, "/.well-known/oauth-authorization-server"),
					() => register(tenant, name),
					() =>
						post(
							"oauth",
							tenant,
							"/oauth/token",
							{ grant_type: "authorization_code", code: "nothing" },
							[],
						),
				])(),
		],
		"ai sdk": [
			5,
			(name, tenant) => {
				const isStreamed = chance.chance(0.6);
				return post(
					"ai sdk",
					tenant,
					"/v4/ai/language-model",
					{
						prompt: [
							{ role: "user", content: [{ type: "text", text: says(name) }] },
						],
					},
					[name],
					{
						"ai-language-model-specification-version": "4",
						"ai-language-model-id": anyModel(),
						"ai-language-model-streaming": String(isStreamed),
					},
				);
			},
		],
		models: [1, (name, tenant) => get("models", tenant, "/v1/models")],
		key: [
			2,
			(name, tenant) =>
				get(
					"key",
					tenant,
					pick(["/v1/key", "/v1/credits", "/", "/livez", "/docs", "/nowhere"]),
				),
		],
	};
	const weighted = Object.entries(kinds).flatMap(([kind, [weight, make]]) =>
		Array(!only || only.includes(kind) ? weight : 0).fill(make),
	);
	const register = (tenant, name) =>
		post(
			"oauth",
			tenant,
			"/oauth/register",
			{
				client_name: name,
				redirect_uris: ["https://app.example/callback"],
				api_key: token(tenant),
			},
			[name],
		);

	/** Any request. A few are spoiled: no key, or a body that is none. */
	const any = () => {
		const request = pick(weighted)(newName(), someone());
		if (chance.chance(0.02)) {
			request.headers.authorization = pick([
				"Bearer nope",
				"Basic x",
				"Bearer ",
				"Bearer mcp_at_nothing",
			]);
		}
		if (request.method === "POST" && chance.chance(0.03)) {
			const text = request.body;
			request.body = Buffer.from(
				pick([
					"",
					"{",
					"[]",
					"null",
					text.subarray(0, -1),
					text.subarray(0, int(text.length)),
					"\u0000",
					"[".repeat(5000),
					"{}",
				]),
			);
		}
		return request;
	};
	/** Keeps the ids an answer tells. */
	const learn = (
		{ kind, method, tenant, names, leaves = names },
		status,
		text,
	) => {
		if (method !== "POST" || status !== 200 || !kept.has(tenant)) {
			return;
		}
		const id = /"id":\s*"((?:resp|conv|file|batch)[-_][\w-]+)"/.exec(text)?.[1];
		const list = {
			responses: "responses",
			conversations: "conversations",
			files: "files",
			batches: "batches",
		}[kind];
		if (
			id &&
			list &&
			!kept.get(tenant)[list].some((other) => other.id === id)
		) {
			keep(tenant, list, { id, names: leaves });
		}
	};

	/** Several requests that belong together, each waiting for the answer to the one before. */
	const stories = {
		async background(ask, complain) {
			const tenant = someone();
			const name = newName();
			const begun = await ask(
				post(
					"background",
					tenant,
					"/v1/responses",
					response(name, { background: true, ...maybe(0.3, { stream: true }) }),
					[name],
				),
			);
			const id = /"id":\s*"(resp_[\w-]+)"/.exec(begun.text)?.[1];
			if (begun.status !== 200 || !id) {
				return;
			}
			const from = Date.now();
			for (;;) {
				await new Promise((done) => setTimeout(done, 300 + int(700)));
				const read = await ask(
					get("background read", tenant, `/v1/responses/${id}`, [name]),
				);
				if (
					read.status !== 200 ||
					!/"status":\s*"(?:queued|in_progress)"/.test(read.text)
				) {
					return;
				}
				if (Date.now() - from > 60_000) {
					complain(
						`a run in the background never ended: ${id} ${read.text.slice(0, 200)}`,
					);
					return;
				}
			}
		},
		async oauth(ask) {
			const tenant = someone();
			const made = await ask(register(tenant, newName()));
			let client;
			try {
				client = JSON.parse(made.text);
			} catch {
				return;
			}
			const query = new URLSearchParams({
				client_id: client.client_id,
				redirect_uri: "https://app.example/callback",
				response_type: "code",
				state: "a",
				code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
				code_challenge_method: "S256",
			});
			const allowed = await ask(
				get("oauth", tenant, `/oauth/authorize?${query}`),
			);
			const code =
				/[?&]code=([^&]+)/.exec(allowed.headers?.location ?? "")?.[1] ?? "none";
			const traded = await ask({
				...post("oauth", tenant, "/oauth/token", {}, []),
				headers: {
					"x-forwarded-for": "203.0.113.7",
					"content-type": "application/x-www-form-urlencoded",
				},
				body: Buffer.from(
					String(
						new URLSearchParams({
							grant_type: "authorization_code",
							code: decodeURIComponent(code),
							redirect_uri: "https://app.example/callback",
							client_id: client.client_id ?? "",
							client_secret: client.client_secret ?? "",
							code_verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
						}),
					),
				),
			});
			const access = /"access_token":\s*"([^"]+)"/.exec(traded.text)?.[1];
			if (access) {
				const name = newName();
				const call = mcp(
					tenant,
					"tools/call",
					{
						name: "chat",
						arguments: {
							model: CHAT,
							messages: [{ role: "user", content: name }],
						},
					},
					[name],
				);
				call.headers.authorization = `Bearer ${access}`;
				await ask({ ...call, kind: "mcp with a grant" });
			}
		},
		async conversation(ask) {
			const tenant = someone();
			const first = newName();
			const names = [first];
			const made = await ask(
				post(
					"conversations",
					tenant,
					"/v1/conversations",
					{ items: [{ type: "message", role: "user", content: first }] },
					names,
				),
			);
			const id = /"id":\s*"(conv_[\w-]+)"/.exec(made.text)?.[1];
			for (let round = int(3); id && round >= 0; round--) {
				const name = newName();
				names.push(name);
				await ask({
					...post(
						"responses",
						tenant,
						"/v1/responses",
						response(name, { conversation: id, ...streams() }),
						[name],
					),
					leaves: names,
				});
				await ask(
					get(
						"conversations",
						tenant,
						`/v1/conversations/${id}/items?limit=20`,
						names,
					),
				);
			}
		},
		async batch(ask) {
			const tenant = someone();
			const name = newName();
			const line = {
				custom_id: "a",
				method: "POST",
				url: "/v1/chat/completions",
				body: { model: CHAT, messages: [{ role: "user", content: name }] },
			};
			const file = await ask(
				form(
					"files",
					tenant,
					"/v1/files",
					[
						["purpose", "batch"],
						["file", JSON.stringify(line), "r.jsonl", "application/jsonl"],
					],
					[name],
				),
			);
			const id = /"id":\s*"(file-[\w-]+)"/.exec(file.text)?.[1];
			if (id) {
				await ask(get("files", tenant, `/v1/files/${id}/content`, [name]));
				await ask(
					post(
						"batches",
						tenant,
						"/v1/batches",
						{
							input_file_id: id,
							endpoint: "/v1/chat/completions",
							completion_window: "24h",
						},
						[],
					),
				);
				await ask(get("files", tenant, `/v1/files/${id}`, [], "DELETE"));
			}
		},
	};
	return {
		any,
		learn,
		stories: Object.values(stories),
		newName,
		someone,
		tokenOf: token,
	};
}
