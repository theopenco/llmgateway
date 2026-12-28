import { serve } from "@hono/node-server";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import { app } from "@/app.js";
import { waitForPendingWork } from "@/lib/pending-work.js";

import {
	calculateCosts,
	encryptProviderKeyForStorage,
} from "@llmgateway/actions";
import { redisClient } from "@llmgateway/cache";
import { db, tables } from "@llmgateway/db";
import { getProviderDefinition } from "@llmgateway/models";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import {
	FakeProvider,
	type FakeHold,
	type FakeReply,
	type FakeUsage,
} from "./fake-provider.js";
import { createGatewayApiTestHarness } from "./gateway-api-test-harness.js";
import { clearCache, waitForLogByRequestId } from "./test-helpers.js";

import type { ServerType } from "@hono/node-server";
import type { Server } from "node:http";

type Path = "/v1/chat/completions" | "/v1/messages" | "/v1/responses";
const KEYS = ["own", "platform"] as const;
type KeyKind = (typeof KEYS)[number];

const OPENAI = "openai/gpt-6.1-sol";
const AZURE = "azure/gpt-6.1-sol";
const ANTHROPIC = "anthropic/claude-opus-4-8";
const MODELS = [OPENAI, AZURE, ANTHROPIC] as const;

/** What text of this many `o200k` tokens is estimated at for other models. */
const least = (tokens: number) => Math.floor((tokens * 85) / 100);

interface Turn {
	role: "system" | "user" | "assistant";
	text: string;
	/** Base64 of a PNG sent along. */
	images?: string[];
}

/** The start of a PNG, all that its size is read from. */
function pngOf(width: number, height: number): string {
	const bytes = Buffer.alloc(33);
	bytes.write("89504e470d0a1a0a0000000d49484452", "hex");
	bytes.writeUInt32BE(width, 16);
	bytes.writeUInt32BE(height, 20);
	return bytes.toString("base64");
}

// 6,400 words of one token each, and more that the provider adds. These models
// have no published tokenizer, so that they are charged for 85% of the words.
const OPENING: Turn[] = [
	{ role: "system", text: " rule".repeat(1600) },
	{ role: "user", text: " word".repeat(4800) },
];
const OPENING_TOKENS = 5440;
const FIRST_USAGE = { prompt: 12_000, written: 11_990 };
// Adds 3,530 words, of which 3,000 are charged.
const LATER: Turn[] = [
	...OPENING,
	{ role: "assistant", text: "Noted" },
	{ role: "user", text: " more".repeat(3528) },
];
const LATER_TOKENS = 8440;
const LATER_USAGE = { prompt: 15_000, cached: 11_990, written: 3000 };
/** What the two turns cost completed, with 10 tokens of output. */
const COMPLETED = {
	[OPENAI]: [0.030095, 0.008819],
	[AZURE]: [0.030095, 0.008819],
	[ANTHROPIC]: [0.0752375, 0.025045],
};

/** One endpoint per spec file, so that they run at the same time. */
export function describeCanceledRequestCost(path: Path) {
	describe(`cost of a canceled request to ${path}`, () => {
		const harness = createGatewayApiTestHarness();
		const provider = new FakeProvider();
		let gateway: ServerType;
		let gatewayUrl = "";

		beforeAll(async () => {
			await provider.start();
			gatewayUrl = await new Promise<string>((resolve) => {
				gateway = serve({ fetch: app.fetch, port: 0 }, (info) =>
					resolve(`http://localhost:${info.port}`),
				);
			});
		});

		afterAll(async () => {
			provider.stop();
			(gateway as Server).closeAllConnections();
			await new Promise<void>((resolve) => gateway.close(() => resolve()));
		});

		beforeEach(async () => {
			await db.insert(tables.apiKey).values({
				id: "token-id",
				...hashApiKeyForStorage("real-token"),
				projectId: "project-id",
				description: "Test API Key",
				createdBy: "user-id",
			});
			for (const id of ["openai", "azure", "anthropic"]) {
				await db.insert(tables.providerKey).values({
					id: `own-${id}`,
					...encryptProviderKeyForStorage("test-key", `own-${id}`, "org-id"),
					provider: id,
					organizationId: "org-id",
					baseUrl: provider.url,
				});
			}
			for (const id of ["OPENAI", "AZURE", "ANTHROPIC"]) {
				vi.stubEnv(`LLM_${id}_API_KEY`, "platform-key");
				vi.stubEnv(`LLM_${id}_BASE_URL`, provider.url);
			}
		});

		afterEach(() => {
			vi.restoreAllMocks();
			vi.unstubAllEnvs();
		});

		async function useKey(kind: KeyKind) {
			await harness.setProjectMode(kind === "own" ? "api-keys" : "credits");
		}

		interface Call {
			model: string;
			turns: Turn[];
			stream: boolean;
			session?: string;
			token?: string;
			extra?: Record<string, unknown>;
		}

		function requestBody({ model, turns, stream, extra }: Call) {
			const last = turns.length - 1;
			// As coding agents do: the newest message carries the cache marker.
			const content = (turn: Turn, index: number) =>
				index === last && model === ANTHROPIC && path !== "/v1/responses"
					? [
							{
								type: "text",
								text: turn.text,
								cache_control: { type: "ephemeral" },
							},
						]
					: turn.text;
			const imagePart = (data: string) =>
				path === "/v1/messages"
					? {
							type: "image",
							source: { type: "base64", media_type: "image/png", data },
						}
					: path === "/v1/responses"
						? {
								type: "input_image",
								image_url: `data:image/png;base64,${data}`,
							}
						: {
								type: "image_url",
								image_url: { url: `data:image/png;base64,${data}` },
							};
			const withImages = (turn: Turn) => [
				...turn.images!.map(imagePart),
				{
					type: path === "/v1/responses" ? "input_text" : "text",
					text: turn.text,
				},
			];
			const messages = turns.map((turn, index) => ({
				role: turn.role,
				content: turn.images ? withImages(turn) : content(turn, index),
			}));
			const base = { model, stream, ...extra };
			if (path === "/v1/responses") {
				return { ...base, input: messages };
			}
			if (path === "/v1/messages") {
				return {
					...base,
					max_tokens: 1000,
					system: turns[0].text,
					messages: messages.slice(1),
				};
			}
			return { ...base, messages };
		}

		async function send(
			call: Call,
			requestId: string,
			signal?: AbortSignal,
			request: typeof app.request = async (url, init) =>
				await fetch(`${gatewayUrl}${url}`, init),
		) {
			return await request(path, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${call.token ?? "real-token"}`,
					"x-request-id": requestId,
					"x-no-fallback": "true",
					...(call.session ? { "x-session-id": call.session } : {}),
				},
				body: JSON.stringify(requestBody(call)),
				signal,
			});
		}

		/** The request's only log row, once nothing of it runs any more. */
		async function logged(requestId: string) {
			const log = await waitForLogByRequestId(requestId);
			expect(await waitForPendingWork(5000)).toBe(0);
			const rows = await db.query.log.findMany({
				where: { requestId: { eq: requestId } },
			});
			expect(rows).toHaveLength(1);
			return log;
		}

		async function complete(call: Call, usage: FakeUsage, reply?: FakeReply) {
			const requestId = crypto.randomUUID();
			provider.next(reply ?? { usage });
			const res = await send(call, requestId);
			expect(res.status).toBe(200);
			await res.text();
			const log = await logged(requestId);
			expect(log).toMatchObject({ canceled: false, hasError: false });
			// The turn is remembered after the response went out.
			await new Promise((resolve) => setTimeout(resolve, 60));
			return log;
		}

		async function cancel(
			call: Call,
			hold: FakeHold,
			reply: Partial<FakeReply> = {},
		) {
			const requestId = crypto.randomUUID();
			const { held, closed } = provider.next({
				usage: LATER_USAGE,
				...reply,
				hold,
			});
			const abort = new AbortController();
			const pending = send(call, requestId, abort.signal)
				.then(async (res) => await res.text())
				.catch(() => "");
			// An answer before that point can only be a rejection: fail with it.
			const early = await Promise.race([held, pending]);
			expect(early).toBeUndefined();
			await new Promise((resolve) => setTimeout(resolve, 50));
			abort.abort();
			await pending;
			await closed;
			const log = await logged(requestId);
			expect(log).toMatchObject({ canceled: true, finishReason: "canceled" });
			return log;
		}

		async function price(model: string, usage: FakeUsage, output = 0) {
			const [providerId, modelId] = model.split("/");
			const costs = await calculateCosts(
				modelId,
				providerId,
				null,
				usage.prompt,
				output,
				usage.cached ?? 0,
				undefined,
				null,
				0,
				undefined,
				0,
				null,
				"org-id",
				undefined,
				null,
				null,
				{ cacheWriteTokens: usage.written ?? 0 },
			);
			return costs.totalCost!;
		}

		const cases = MODELS.flatMap((model) =>
			KEYS.map((key) => ({ model, key }) as const),
		);
		const streamed: FakeHold[] = ["request", "headers", "opening", "text"];
		const holds = [
			...streamed.map((hold) => ({ hold, stream: true })),
			{ hold: "request" as const, stream: false },
			{ hold: "text" as const, stream: false },
		];
		/** Anthropic counts the prompt in its first streamed event. */
		const isReported = (model: string, stream: boolean, hold: FakeHold) =>
			model === ANTHROPIC && stream && (hold === "opening" || hold === "text");

		describe.each(cases)("$model, $key key", ({ model, key }) => {
			beforeEach(async () => await useKey(key));

			test.each(holds)(
				"a first turn canceled at $hold (streamed: $stream) is new input",
				async ({ hold, stream }) => {
					const log = await cancel({ model, turns: OPENING, stream }, hold, {
						usage: FIRST_USAGE,
					});
					const reported = isReported(model, stream, hold);
					const usage = reported
						? FIRST_USAGE
						: { prompt: OPENING_TOKENS, written: OPENING_TOKENS };
					expect(log.promptTokens).toBe(String(usage.prompt));
					expect(log.cacheWriteTokens).toBe(String(usage.written));
					expect(Number(log.cachedTokens ?? 0)).toBe(0);
					expect(log.estimatedCost).toBe(!(reported && hold === "opening"));
					expect(log.cost).toBeCloseTo(
						await price(model, usage, Number(log.completionTokens ?? 0)),
						10,
					);
				},
			);

			test.each(holds)(
				"a later turn canceled at $hold (streamed: $stream) pays the cached price for the earlier one",
				async ({ hold, stream }) => {
					await complete({ model, turns: OPENING, stream }, FIRST_USAGE);
					const log = await cancel({ model, turns: LATER, stream }, hold);
					expect(log).toMatchObject({
						promptTokens: "15000",
						cachedTokens: "11990",
						cacheWriteTokens: "3000",
						estimatedCost: !(
							isReported(model, stream, hold) && hold === "opening"
						),
					});
					expect(log.cost).toBeCloseTo(
						await price(model, LATER_USAGE, Number(log.completionTokens ?? 0)),
						10,
					);

					// The same request, completed with little more than what was delivered.
					const completed = await complete(
						{ model, turns: LATER, stream },
						LATER_USAGE,
					);
					expect(log.cost!).toBeGreaterThan(0);
					expect(log.cost!).toBeLessThanOrEqual(completed.cost!);
				},
			);

			test.each([
				{ stream: true, interrupted: false },
				{ stream: false, interrupted: false },
				{ stream: true, interrupted: true },
				{ stream: false, interrupted: true },
			])(
				"completed turns cost what the provider counted (streamed: $stream, with a cancel between: $interrupted)",
				async ({ stream, interrupted }) => {
					const usual = { estimatedCost: false, canceled: false };
					const first = { model, turns: OPENING, stream };
					expect(await complete(first, FIRST_USAGE)).toMatchObject({
						...usual,
						cost: COMPLETED[model][0],
						promptTokens: "12000",
						cacheWriteTokens: "11990",
					});
					const later = { model, turns: LATER, stream };
					if (interrupted) {
						await cancel(later, "request");
					}
					expect(await complete(later, LATER_USAGE)).toMatchObject({
						...usual,
						cost: COMPLETED[model][1],
						promptTokens: "15000",
						cachedTokens: "11990",
						cacheWriteTokens: "3000",
					});
				},
			);
		});

		describe("platform key", () => {
			const call: Call = { model: OPENAI, turns: LATER, stream: true };
			const opening: Call = { ...call, turns: OPENING };
			const fresh = {
				promptTokens: String(LATER_TOKENS),
				cacheWriteTokens: String(LATER_TOKENS),
			};
			beforeEach(async () => await useKey("platform"));

			test("canceling the same turn again costs no more than completing it", async () => {
				await complete(opening, FIRST_USAGE);
				await cancel(call, "opening");
				const again = await cancel(call, "opening");
				expect(again).toMatchObject({
					promptTokens: "15000",
					cachedTokens: "15000",
				});
				const completed = await complete(call, {
					prompt: 15_000,
					cached: 14_990,
				});
				expect(again.cost!).toBeGreaterThan(0);
				expect(again.cost!).toBeLessThanOrEqual(completed.cost!);
			});

			// Tokens per line, as counted by OpenAI's and the last public Claude one.
			test.each([
				["English", "The invoice arrived on Monday morning.", 7, 8],
				["German", "Die Rechnung für März ist überfällig.", 9, 15],
				["Chinese", "发票已经在星期一早上寄出。", 11, 15],
				["code", "for (const a of list) { total += a; }", 13, 14],
				["JSON", '{"id":17,"ok":true,"tags":["a","b"]}', 15, 16],
			])(
				"a first turn in %s costs at most what it costs completed",
				async (_, line, openai, claude) => {
					const turns: Turn[] = [
						{ role: "system", text: "Be brief." },
						{ role: "user", text: `${line}\n`.repeat(1000) },
					];
					for (const [model, count] of [
						["openai/gpt-5.6-sol", openai],
						[ANTHROPIC, claude],
					] as const) {
						for (const stream of [true, false]) {
							const first: Call = { model, turns, stream };
							const canceled = await cancel(first, "request");
							const tokens = Number(canceled.promptTokens);
							const words = count * 1000;
							expect(tokens).toBeLessThanOrEqual(words + 3);
							expect(tokens).toBeGreaterThan(words / 2);
							const prompt = words + 10;
							const completed = await complete(first, {
								prompt,
								written: words,
							});
							expect(canceled.cost!).toBeGreaterThan(0);
							expect(canceled.cost!).toBeLessThanOrEqual(completed.cost!);
							await clearCache();
						}
					}
				},
			);

			// The system message has 1,600 words.
			const sharedInstructions = {
				promptTokens: String(LATER_TOKENS),
				cachedTokens: String(least(1600)),
				cacheWriteTokens: String(LATER_TOKENS - least(1600)),
				estimatedCost: true,
			};

			test("of another conversation only the same instructions are cached", async () => {
				await complete(opening, FIRST_USAGE);
				const other = (word: string) => ({
					...call,
					turns: LATER.map((turn, index) =>
						index === 1 ? { ...turn, text: word.repeat(4800) } : turn,
					),
				});
				const canceled = await cancel(other(" ward"), "opening");
				expect(canceled).toMatchObject(sharedInstructions);
				const completed = await complete(other(" wood"), {
					prompt: 10_000,
					cached: 1600,
					written: 8390,
				});
				expect(canceled.cost!).toBeLessThanOrEqual(completed.cost!);

				const turns = LATER.map((turn, index) =>
					index === 0 ? { ...turn, text: " law".repeat(1600) } : turn,
				);
				expect(await cancel({ ...call, turns }, "opening")).toMatchObject(
					fresh,
				);
			});

			test("images added after the remembered turn are charged", async () => {
				await complete(opening, FIRST_USAGE);
				const turns = LATER.map((turn, index) =>
					index === 3
						? { ...turn, images: [pngOf(1024, 1024), pngOf(64, 64)] }
						: turn,
				);
				const canceled = await cancel({ ...call, turns }, "opening");
				// One token per 32 by 32 pixels. OpenAI counted 1.2 in a real request.
				const images = 1024 + 4;
				expect(canceled).toMatchObject({
					promptTokens: String(15_000 + images),
					cachedTokens: "11990",
					cacheWriteTokens: String(3000 + images),
					estimatedCost: true,
				});
				const usage = { prompt: 16_233, cached: 11_990, written: 4233 };
				const completed = await complete({ ...call, turns }, usage);
				expect(completed.cost).toBeCloseTo(await price(OPENAI, usage, 10), 10);
				expect(completed.estimatedCost).toBe(false);
				expect(canceled.cost!).toBeLessThanOrEqual(completed.cost!);
			});

			test("the same first turn canceled again is charged as cached", async () => {
				const first = await cancel(opening, "opening");
				expect(first).toMatchObject({
					promptTokens: String(OPENING_TOKENS),
					cachedTokens: null,
					cacheWriteTokens: String(OPENING_TOKENS),
				});
				const repeat = await cancel(opening, "opening");
				expect(repeat).toMatchObject({
					promptTokens: String(OPENING_TOKENS),
					cachedTokens: String(OPENING_TOKENS),
					cacheWriteTokens: null,
					estimatedCost: true,
				});
				expect(repeat.cost!).toBeGreaterThan(0);
				expect(repeat.cost!).toBeLessThan(first.cost! / 5);
				// A turn the provider counts costs what it always does.
				const log = await complete(opening, FIRST_USAGE);
				expect(log).toMatchObject({ cost: 0.030095, estimatedCost: false });
			});

			test("another response format is not used, the same one is", async () => {
				const format = (field: string) => {
					const schema = {
						type: "object",
						properties: { [field]: { type: "string" } },
					};
					const named = { name: "answer", schema };
					return path === "/v1/messages"
						? { output_config: { format: { type: "json_schema", schema } } }
						: path === "/v1/responses"
							? { text: { format: { type: "json_schema", ...named } } }
							: {
									response_format: { type: "json_schema", json_schema: named },
								};
				};
				await complete({ ...opening, extra: format("a") }, FIRST_USAGE);
				expect(
					await cancel({ ...call, extra: format("b") }, "opening"),
				).toMatchObject(fresh);
				expect(
					await cancel({ ...call, extra: format("a") }, "opening"),
				).toMatchObject({ promptTokens: "15000", cachedTokens: "11990" });
			});

			test("a turn without the web search tool is not used with it", async () => {
				const extra = {
					tools:
						path === "/v1/messages"
							? [{ type: "web_search_20250305", name: "web_search" }]
							: [{ type: "web_search" }],
				};
				await complete(opening, FIRST_USAGE);
				expect(await cancel({ ...call, extra }, "opening")).toMatchObject(
					fresh,
				);
			});

			test("of another session only the same instructions are cached", async () => {
				await complete({ ...opening, session: "one" }, FIRST_USAGE);
				expect(
					await cancel({ ...call, session: "two" }, "opening"),
				).toMatchObject(sharedInstructions);
				expect(
					await cancel({ ...call, session: "one" }, "opening"),
				).toMatchObject({ promptTokens: "15000", cachedTokens: "11990" });
			});

			test("another model is not used", async () => {
				await complete(opening, FIRST_USAGE);
				expect(
					await cancel({ ...call, model: "openai/gpt-6.1-terra" }, "opening"),
				).toMatchObject(fresh);
			});

			test("another provider is not used", async () => {
				await complete(opening, FIRST_USAGE);
				expect(
					await cancel({ ...call, model: AZURE }, "opening"),
				).toMatchObject(fresh);
			});

			test("the customer's own key does not use the platform's cache", async () => {
				await complete(opening, FIRST_USAGE);
				await useKey("own");
				await clearCache({ keep: "prompt_usage:" });
				expect(await cancel(call, "opening")).toMatchObject(fresh);
			});

			test("another organization is not used", async () => {
				await db.insert(tables.organization).values({
					id: "org-two",
					name: "Second Organization",
					billingEmail: "user",
					plan: "pro",
					retentionLevel: "retain",
					credits: "100.00",
				});
				await db.insert(tables.userOrganization).values({
					userId: "user-id",
					organizationId: "org-two",
				});
				await db.insert(tables.project).values({
					id: "project-two",
					name: "Second Project",
					organizationId: "org-two",
					mode: "credits",
				});
				await db.insert(tables.apiKey).values({
					id: "token-two",
					...hashApiKeyForStorage("second-token"),
					projectId: "project-two",
					description: "Second API Key",
					createdBy: "user-id",
				});
				await complete(opening, FIRST_USAGE);
				expect(
					await cancel({ ...call, token: "second-token" }, "opening"),
				).toMatchObject(fresh);
			});

			test("only counts are stored, and they expire", async () => {
				await complete(opening, FIRST_USAGE);
				await cancel(call, "opening");
				const keys = await redisClient.keys("prompt_usage:*");
				// Two turns and the instructions they share.
				expect(keys).toHaveLength(3);
				for (const key of keys) {
					expect(key).toMatch(/^prompt_usage:[0-9a-f]{64}$/);
					expect(await redisClient.get(key)).toMatch(/^\d+:\d+$/);
					const ttl = await redisClient.ttl(key);
					expect(ttl).toBeGreaterThan(0);
					expect(ttl).toBeLessThanOrEqual(24 * 60 * 60);
				}
			});

			test.each(["fails", "hangs"])(
				"when a Redis read %s, the provider may have the prompt cached",
				async (failure) => {
					await complete(opening, FIRST_USAGE);
					let reads = 0;
					const createPipeline = redisClient.pipeline.bind(redisClient);
					vi.spyOn(redisClient, "pipeline").mockImplementation(() => {
						const pipeline = createPipeline();
						const mget = pipeline.mget.bind(pipeline);
						pipeline.mget = ((keys: string[]) => {
							if (!String(keys).includes("prompt_usage:")) {
								return mget(keys);
							}
							reads++;
							pipeline.exec = async () =>
								await (failure === "fails"
									? Promise.reject(new Error("redis down"))
									: new Promise(() => {}));
							return pipeline;
						}) as typeof pipeline.mget;
						return pipeline;
					});
					const canceled = await cancel(call, "opening");
					expect(canceled).toMatchObject({
						promptTokens: String(LATER_TOKENS),
						cachedTokens: String(LATER_TOKENS),
						cacheWriteTokens: null,
						estimatedCost: true,
					});
					expect(reads).toBe(1);
					vi.restoreAllMocks();
					const completed = await complete(call, LATER_USAGE);
					expect(canceled.cost!).toBeGreaterThan(0);
					expect(canceled.cost!).toBeLessThanOrEqual(completed.cost!);
				},
			);

			test("a cancel that meets the end is charged once, at most in full", async () => {
				await complete(opening, FIRST_USAGE);
				const usage = { ...LATER_USAGE, output: 400 };
				const full = await price(OPENAI, LATER_USAGE, 400);
				for (let delay = 0; delay < 24; delay += 3) {
					const requestId = crypto.randomUUID();
					const abort = new AbortController();
					provider.next({ usage });
					const res = await send(call, requestId, abort.signal).catch(
						() => null,
					);
					const rest = res?.text().catch(() => "");
					await new Promise((resolve) => setTimeout(resolve, delay));
					abort.abort();
					await rest;
					const log = await logged(requestId);
					expect(log.cost!).toBeGreaterThan(0);
					expect(log.cost!).toBeLessThanOrEqual(full + 1e-12);
				}
			});

			test("a search that nothing reports is not added to a remembered turn", async () => {
				const extra =
					path === "/v1/messages"
						? { tools: [{ type: "web_search_20250305", name: "web_search" }] }
						: path === "/v1/responses"
							? { tools: [{ type: "web_search" }] }
							: { tools: [{ type: "web_search" }] };
				await complete({ ...opening, extra }, FIRST_USAGE);
				const log = await cancel({ ...call, extra }, "request");
				expect(log.cachedTokens).toBe("11990");
				expect(log.webSearchCost ?? 0).toBe(0);
			});

			test("text that a search added is not part of the remembered turn", async () => {
				const extra = {
					tools:
						path === "/v1/messages"
							? [{ type: "web_search_20250305", name: "web_search" }]
							: [{ type: "web_search" }],
				};
				await complete({ ...opening, extra }, FIRST_USAGE, {
					usage: FIRST_USAGE,
					webSearch: true,
				});
				const log = await cancel({ ...call, extra }, "opening");
				expect(Number(log.promptTokens)).toBeLessThan(12_000);
			});

			test.each([true, false])(
				"a tool that allows any JSON value is logged and priced (streamed: %s)",
				async (stream) => {
					const schema = {
						type: "object",
						properties: { a: { enum: [{ toString: "x" }, null] } },
					};
					const tool =
						path === "/v1/messages"
							? { name: "pick", input_schema: schema }
							: path === "/v1/responses"
								? { type: "function", name: "pick", parameters: schema }
								: {
										type: "function",
										function: { name: "pick", parameters: schema },
									};
					const log = await cancel(
						{ ...call, stream, extra: { tools: [tool] } },
						"opening",
					);
					expect(Number(log.promptTokens)).toBeGreaterThan(OPENING_TOKENS);
					expect(Number(log.cost)).toBeGreaterThan(0);
				},
			);

			test("leaving while the request is being routed leaves nothing running", async () => {
				for (const delay of [1, 3, 6, 10, 15]) {
					const requestId = crypto.randomUUID();
					const abort = new AbortController();
					provider.next({ usage: LATER_USAGE });
					const pending = send(call, requestId, abort.signal).catch(() => null);
					await new Promise((resolve) => setTimeout(resolve, delay));
					abort.abort();
					await pending;
					await new Promise((resolve) => setTimeout(resolve, 150));
					expect(await waitForPendingWork(2000)).toBe(0);
					const rows = await db.query.log.findMany({
						where: { requestId: { eq: requestId } },
					});
					expect(rows.length).toBeLessThanOrEqual(1);
				}
			});

			test.each([true, false])(
				"a request canceled before the provider was called is free (streamed: %s)",
				async (stream) => {
					const requestId = crypto.randomUUID();
					const abort = new AbortController();
					const before = provider.requests;
					const any = AbortSignal.any.bind(AbortSignal);
					// The gateway builds this signal right before the provider call.
					vi.spyOn(AbortSignal, "any").mockImplementation((signals) => {
						abort.abort();
						return any(signals);
					});
					await send({ ...call, stream }, requestId, abort.signal, app.request)
						.then(async (res) => await res.text())
						.catch(() => null);
					const log = await logged(requestId);
					expect(provider.requests).toBe(before);
					expect(log).toMatchObject({
						canceled: true,
						cost: null,
						promptTokens: null,
						estimatedCost: false,
					});
				},
			);

			test.each([true, false])(
				"a request canceled before its content was classified is one log row (streamed: %s)",
				async (stream) => {
					await harness.setContentFilterSettings({ providerIds: ["openai"] });
					const originalFetch = globalThis.fetch;
					vi.spyOn(globalThis, "fetch").mockImplementation(
						async (input, init) => {
							if (!String(input).endsWith("/moderations")) {
								return await originalFetch(input, init);
							}
							await new Promise((resolve) => setTimeout(resolve, 400));
							return Response.json({
								results: [{ flagged: false, category_scores: {} }],
							});
						},
					);
					const log = await cancel({ ...call, stream }, "request");
					expect(log.gatewayContentFilterEvaluation).not.toBeNull();
					expect(log.cost).toBeGreaterThan(0);
				},
			);

			test("without billing for canceled requests nothing is charged or stored", async () => {
				vi.stubEnv("BILL_CANCELLED_REQUESTS", "false");
				await complete(opening, FIRST_USAGE);
				expect(await redisClient.keys("prompt_usage:*")).toHaveLength(0);
				const log = await cancel(call, "opening");
				expect(log).toMatchObject({ cost: null, estimatedCost: false });
			});

			test.skipIf(path === "/v1/messages")(
				"flex is priced as flex before the provider confirms it",
				async () => {
					const extra = { service_tier: "flex" };
					const flex = await cancel({ ...call, extra }, "request");
					await clearCache();
					const standard = await cancel(
						{ ...call, session: "other" },
						"request",
					);
					expect(flex.promptTokens).toBe(standard.promptTokens);
					expect(flex.cost).toBeCloseTo(standard.cost! / 2, 10);
				},
			);

			test.skipIf(path !== "/v1/responses").each([true, false])(
				"a response that completes without its client is kept (streamed: %s)",
				async (stream) => {
					const definition = getProviderDefinition("openai")!;
					vi.spyOn(definition, "cancellation", "get").mockReturnValue(false);
					const requestId = crypto.randomUUID();
					const abort = new AbortController();
					provider.next({ usage: FIRST_USAGE, pause: 200 });
					const pending = send(
						{ model: OPENAI, turns: OPENING, stream },
						requestId,
						abort.signal,
					).then(async (res) => await res.text());
					setTimeout(() => abort.abort(), 120);
					await expect(pending).rejects.toThrow();
					const log = await logged(requestId);
					expect(log).toMatchObject({ canceled: false, cost: 0.030095 });
					const stored = await fetch(`${gatewayUrl}/v1/responses/${log.id}`, {
						headers: { Authorization: "Bearer real-token" },
					});
					expect(stored.status).toBe(200);
				},
			);

			test.skipIf(path === "/v1/responses")(
				"a message of several texts is found again without its marker",
				async () => {
					const parts = (marker?: object) => [
						{ type: "text", text: "a".repeat(16_000) },
						{ type: "text", text: "b".repeat(16_000), ...marker },
					];
					const post = (content: unknown[], id: string, signal?: AbortSignal) =>
						fetch(`${gatewayUrl}${path}`, {
							method: "POST",
							headers: {
								"Content-Type": "application/json",
								Authorization: "Bearer real-token",
								"x-request-id": id,
							},
							body: JSON.stringify({
								model: ANTHROPIC,
								stream: true,
								max_tokens: 1000,
								messages: content,
							}),
							signal,
						});
					const marker = { cache_control: { type: "ephemeral" } };
					const first = crypto.randomUUID();
					provider.next({ usage: FIRST_USAGE });
					await (
						await post([{ role: "user", content: parts(marker) }], first)
					).text();
					await logged(first);
					await new Promise((resolve) => setTimeout(resolve, 60));

					const second = crypto.randomUUID();
					const abort = new AbortController();
					const { held } = provider.next({
						usage: LATER_USAGE,
						hold: "headers",
					});
					const pending = post(
						[
							{ role: "user", content: parts() },
							{ role: "assistant", content: "Noted" },
							{
								role: "user",
								content: [
									{ type: "text", text: " more".repeat(3528), ...marker },
								],
							},
						],
						second,
						abort.signal,
					).catch(() => null);
					await held;
					abort.abort();
					await pending;
					expect(await logged(second)).toMatchObject({
						promptTokens: "15000",
						cachedTokens: "11990",
						cacheWriteTokens: "3000",
					});
				},
			);

			// Tokens per text, with a marker or without. Anthropic accepts four, and
			// /v1/messages joins texts that have none.
			test.skipIf(path === "/v1/responses").each([
				[
					"the marked text",
					[
						[6000, true],
						[1000, false],
					],
					6000,
				],
				[
					"the last marked text",
					[
						[2000, true],
						[4000, true],
						[1000, false],
					],
					6000,
				],
				[
					"the fourth marked text",
					[
						[1500, true],
						[1500, true],
						[1500, true],
						[1500, true],
						[1000, true],
					],
					6000,
				],
				[
					"a long text the gateway marks",
					[
						[6000, false],
						[1000, false],
					],
					path === "/v1/messages" ? 7000 : 6000,
				],
			] as [string, [number, boolean][], number][])(
				"the cache is written up to %s of a message",
				async (_, texts, written) => {
					const requestId = crypto.randomUUID();
					const abort = new AbortController();
					const { held } = provider.next({
						usage: FIRST_USAGE,
						hold: "request",
					});
					const content = texts.map(([tokens, isMarked]) => ({
						type: "text",
						text: " more".repeat(tokens),
						...(isMarked && { cache_control: { type: "ephemeral" } }),
					}));
					const pending = fetch(`${gatewayUrl}${path}`, {
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							Authorization: "Bearer real-token",
							"x-request-id": requestId,
						},
						body: JSON.stringify({
							model: ANTHROPIC,
							max_tokens: 1000,
							messages: [{ role: "user", content }],
						}),
						signal: abort.signal,
					}).catch(() => null);
					await held;
					abort.abort();
					await pending;
					const log = await logged(requestId);
					expect(log.promptTokens).toBe(String(least(7000)));
					// The JSON around the unmarked text counts with it.
					expect(Number(log.cacheWriteTokens)).toBeLessThanOrEqual(
						least(written),
					);
					expect(Number(log.cacheWriteTokens)).toBeGreaterThan(
						least(written) - 20,
					);
					expect(log.cost).toBeCloseTo(
						await price(ANTHROPIC, {
							prompt: least(7000),
							written: Number(log.cacheWriteTokens),
						}),
						10,
					);
				},
			);

			test.skipIf(path !== "/v1/chat/completions")(
				"the cache is written up to the marked text of a tool result with an image",
				async () => {
					const requestId = crypto.randomUUID();
					const abort = new AbortController();
					const { held } = provider.next({
						usage: FIRST_USAGE,
						hold: "request",
					});
					const text = (tokens: number, extra?: object) => ({
						type: "text",
						text: " a".repeat(tokens),
						...extra,
					});
					const call = {
						id: "call_1",
						type: "function",
						function: { name: "look", arguments: "{}" },
					};
					const pixel =
						"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
					const pending = fetch(`${gatewayUrl}${path}`, {
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							Authorization: "Bearer real-token",
							"x-request-id": requestId,
						},
						body: JSON.stringify({
							model: OPENAI,
							prompt_cache_options: { mode: "explicit" },
							messages: [
								{ role: "user", content: "Look" },
								{ role: "assistant", content: null, tool_calls: [call] },
								{
									role: "tool",
									tool_call_id: "call_1",
									content: [
										text(6000, {
											prompt_cache_breakpoint: { mode: "explicit" },
										}),
										text(1000),
										{
											type: "image_url",
											image_url: { url: `data:image/png;base64,${pixel}` },
										},
									],
								},
							],
						}),
						signal: abort.signal,
					}).catch(() => null);
					await held;
					abort.abort();
					await pending;
					const log = await logged(requestId);
					expect(Number(log.promptTokens)).toBeGreaterThan(least(7000));
					expect(Number(log.cacheWriteTokens)).toBeLessThan(least(6000) + 10);
					expect(Number(log.cacheWriteTokens)).toBeGreaterThan(
						least(6000) - 100,
					);
				},
			);

			test("a prompt without text still costs something", async () => {
				const log = await cancel(
					{
						...call,
						turns: [
							{ role: "system", text: "" },
							{ role: "user", text: "?" },
						],
					},
					"request",
				);
				expect(log.cost!).toBeGreaterThan(0);
			});
		});
	});
}
