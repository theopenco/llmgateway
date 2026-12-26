import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { db, tables } from "@llmgateway/db";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

import { app } from "./app.js";
import { resetKeyHealth } from "./lib/api-key-health.js";
import {
	PLATFORM_PROVIDER_ERROR_MESSAGE,
	PLATFORM_PROVIDER_REJECTION_MESSAGE,
} from "./lib/provider-account-errors.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";
import { buildAwsEventStreamMessage } from "./test-utils/mock-openai-server.js";
import { waitForLogs } from "./test-utils/test-helpers.js";

type Source = "platform" | "own";
type Reply = () => Response | Promise<Response>;

const TOKEN = "platform-errors-token";
const HOST = "relay.invented-network.example";
const ACCOUNT = "invented-account-77";
const PROVIDER_CODE = "invented_quota_code";
const ACCOUNT_ERROR = {
	message: `Quota of ${ACCOUNT} exceeded on ${HOST}`,
	type: PROVIDER_CODE,
	code: PROVIDER_CODE,
};
const HIDDEN = [HOST, ACCOUNT, PROVIDER_CODE];

const NETWORK_MESSAGE = `connect ECONNREFUSED ${HOST}:443`;
const networkError = () =>
	new TypeError(NETWORK_MESSAGE, {
		cause: Object.assign(new Error(`getaddrinfo ENOTFOUND ${HOST}`), {
			code: "ENOTFOUND",
		}),
	});
const socketError = () =>
	new TypeError("terminated", {
		cause: Object.assign(new Error(`other side closed ${HOST}`), {
			code: "UND_ERR_SOCKET",
		}),
	});

const json =
	(status: number, body: unknown): Reply =>
	() =>
		new Response(typeof body === "string" ? body : JSON.stringify(body), {
			status,
			headers: { "Content-Type": "application/json" },
		});

function body(chunks: string[], error?: Error, contentType?: string): Response {
	const parts = [...chunks];
	return new Response(
		new ReadableStream<Uint8Array>({
			pull(controller) {
				const next = parts.shift();
				if (next !== undefined) {
					controller.enqueue(new TextEncoder().encode(next));
				} else if (error) {
					controller.error(error);
				} else {
					controller.close();
				}
			},
		}),
		{ headers: { "Content-Type": contentType ?? "text/event-stream" } },
	);
}

const frame = (event: unknown) => `data: ${JSON.stringify(event)}\n\n`;
const OUTPUT = frame({
	id: "cmpl-1",
	object: "chat.completion.chunk",
	created: 1,
	model: "gpt-4o-mini",
	choices: [
		{
			index: 0,
			delta: { role: "assistant", content: "hello" },
			finish_reason: null,
		},
	],
});

interface ErrorBody {
	error: Record<string, unknown> & { message: string };
}

/** The error of a JSON answer, or of the `error` event of a stream. */
function readError(text: string): ErrorBody["error"] {
	if (text.startsWith("{")) {
		return (JSON.parse(text) as ErrorBody).error;
	}
	const data = text.match(/event: error\ndata: (.*)/)?.[1];
	if (!data) {
		throw new Error(`No error event in ${text}`);
	}
	return (JSON.parse(data) as ErrorBody).error;
}

describe("provider errors on platform credentials", () => {
	const harness = createGatewayApiTestHarness();

	beforeEach(async () => {
		resetKeyHealth();
		// Only the seeded key may serve these requests.
		for (const name of Object.keys(process.env)) {
			if (name.startsWith("LLM_")) {
				vi.stubEnv(name, "");
			}
		}
		vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "true");
		await db.insert(tables.apiKey).values({
			id: "platform-errors-api-key",
			...hashApiKeyForStorage(TOKEN),
			projectId: "project-id",
			description: "Platform provider error test key",
			createdBy: "user-id",
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	async function mockProvider(provider: string, source: Source, reply: Reply) {
		const own = source === "own";
		const id = `${source}-${provider}`;
		const key = `token-${id}`;
		await harness.setProjectMode(own ? "api-keys" : "credits");
		await harness.setOrganizationCredits("100");
		await db.insert(tables.providerKey).values({
			id,
			provider,
			...(own
				? { organizationId: "org-id", baseUrl: harness.mockServerUrl }
				: {
						organizationId: null,
						managed: true,
						config: { baseUrl: harness.mockServerUrl },
					}),
			...encryptProviderKeyForStorage(key, id, own ? "org-id" : null),
		});
		const originalFetch = globalThis.fetch;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = input instanceof Request ? input.url : String(input);
			if (url.includes(HOST)) {
				throw networkError();
			}
			const headers = [...new Headers(init?.headers).values()].join(" ");
			return headers.includes(key) || url.includes(key)
				? await reply()
				: await originalFetch(input, init);
		});
	}

	async function send(
		path: string,
		payload: Record<string, unknown> | FormData,
	) {
		const isForm = payload instanceof FormData;
		const res = await app.request(path, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${TOKEN}`,
				"x-no-fallback": "true",
				...(!isForm && { "Content-Type": "application/json" }),
			},
			body: isForm ? payload : JSON.stringify(payload),
		});
		return { status: res.status, text: await res.text() };
	}

	const chat = (stream: boolean, model = "openai/gpt-4o-mini") =>
		send("/v1/chat/completions", {
			model,
			stream,
			messages: [{ role: "user", content: "hi" }],
		});

	async function storedErrors() {
		return JSON.stringify(
			(await waitForLogs(1)).map((log) => log.errorDetails),
		);
	}

	function expectHidden(text: string) {
		for (const hidden of HIDDEN) {
			expect(text).not.toContain(hidden);
		}
	}

	interface FailureCase {
		name: string;
		stream: boolean;
		reply: Reply;
		status: number;
		/** What a platform customer reads. */
		message: string;
		code: string;
		/** What stays readable on the customer's own key and on the log row. */
		raw?: string;
	}

	const NEUTRAL = {
		message: PLATFORM_PROVIDER_ERROR_MESSAGE,
		code: "upstream_error",
		raw: ACCOUNT,
	};
	const TRUNCATED = "Upstream stream terminated unexpectedly before completion";

	const FAILURES: FailureCase[] = [
		...[false, true].flatMap((stream): FailureCase[] => [
			{
				name: "HTTP 503",
				stream,
				reply: json(503, { error: ACCOUNT_ERROR }),
				status: stream ? 200 : 500,
				...NEUTRAL,
			},
			{
				name: "HTTP 429",
				stream,
				reply: json(429, { error: ACCOUNT_ERROR }),
				status: stream ? 200 : 500,
				...NEUTRAL,
			},
			{
				name: "HTTP 401",
				stream,
				reply: json(401, { error: ACCOUNT_ERROR }),
				status: stream ? 200 : 500,
				...NEUTRAL,
				code: "gateway_error",
			},
			{
				name: "a network error",
				stream,
				reply: () => Promise.reject(networkError()),
				status: stream ? 200 : 502,
				message: "Failed to connect to provider",
				code: "fetch_failed",
				raw: NETWORK_MESSAGE,
			},
			{
				name: "a timeout",
				stream,
				reply: () =>
					Promise.reject(new DOMException(NETWORK_MESSAGE, "TimeoutError")),
				status: stream ? 200 : 504,
				message: "Upstream provider timeout",
				code: "timeout",
				raw: NETWORK_MESSAGE,
			},
		]),
		{
			name: "a lost connection while reading the answer",
			stream: false,
			reply: () => body(['{"id":'], networkError(), "application/json"),
			status: 502,
			message: "Failed to read response from provider",
			code: "fetch_failed",
			raw: NETWORK_MESSAGE,
		},
		{
			name: "an answer that is not JSON",
			stream: false,
			reply: json(200, ACCOUNT),
			status: 502,
			message: "Failed to read response from provider",
			code: "fetch_failed",
			raw: "is not valid JSON",
		},
		{
			name: "an error as the first event",
			stream: true,
			reply: () => body([frame({ error: ACCOUNT_ERROR })]),
			status: 200,
			...NEUTRAL,
		},
		{
			name: "a lost connection before the first event",
			stream: true,
			reply: () => body([], networkError()),
			status: 200,
			...NEUTRAL,
			code: "stream_read_error",
			raw: NETWORK_MESSAGE,
		},
		{
			name: "an error after output",
			stream: true,
			reply: () => body([OUTPUT, frame({ error: ACCOUNT_ERROR })]),
			status: 200,
			...NEUTRAL,
		},
		{
			name: "a lost connection after output",
			stream: true,
			reply: () => body([OUTPUT, `data: {"note":"${ACCOUNT}`], networkError()),
			status: 200,
			...NEUTRAL,
			code: "streaming_error",
			raw: HOST,
		},
		{
			name: "a closed socket after output",
			stream: true,
			reply: () => body([OUTPUT, `data: {"note":"${ACCOUNT}`], socketError()),
			status: 200,
			message: TRUNCATED,
			code: "streaming_error",
			raw: HOST,
		},
		{
			name: "a closed socket after a trailing error",
			stream: true,
			reply: () =>
				body(
					[OUTPUT, JSON.stringify({ error: { ...ACCOUNT_ERROR, code: 429 } })],
					socketError(),
				),
			status: 200,
			...NEUTRAL,
			code: "streaming_error",
			raw: HOST,
		},
		{
			name: "a timeout after output",
			stream: true,
			reply: () =>
				body([OUTPUT], new DOMException(NETWORK_MESSAGE, "TimeoutError")),
			status: 200,
			message: "Upstream provider timeout",
			code: "timeout",
			raw: NETWORK_MESSAGE,
		},
		{
			name: "a trailing error after output",
			stream: true,
			reply: () => body([OUTPUT, JSON.stringify({ error: ACCOUNT_ERROR })]),
			status: 200,
			...NEUTRAL,
			code: "stream_truncated",
		},
		{
			name: "a stream cut inside an event",
			stream: true,
			reply: () => body([OUTPUT, `data: {"note":"${ACCOUNT}`]),
			status: 200,
			message: TRUNCATED,
			code: "stream_truncated",
			raw: ACCOUNT,
		},
	];

	describe.each(FAILURES)(
		"chat, stream $stream: $name",
		({ stream, reply, status, message, code, raw }) => {
			it("answers without the provider's text on a platform key", async () => {
				await mockProvider("openai", "platform", reply);

				const res = await chat(stream);

				expect(res.status, res.text).toBe(status);
				expect(readError(res.text)).toMatchObject({ message, code });
				expectHidden(res.text);
				expect(res.text).not.toMatch(/ENOTFOUND|UND_ERR|is not valid JSON/);
				expect(await storedErrors()).toContain(raw);
			});

			it("keeps the provider's text on the customer's own key", async () => {
				await mockProvider("openai", "own", reply);

				const res = await chat(stream);

				expect(res.status, res.text).toBe(status);
				expect(res.text).toContain(raw);
				expect(await storedErrors()).toContain(raw);
			});
		},
	);

	describe.each([false, true])("chat, stream %s", (stream) => {
		const status = (code: number) => (stream ? 200 : code);

		it.each(["platform", "own"] as const)(
			"keeps an error about the request itself on a %s key",
			async (source) => {
				const error = {
					message: "Invalid value for 'temperature': must be at most 2",
					type: "invalid_request_error",
					param: "temperature",
					code: "invalid_value",
				};
				await mockProvider("openai", source, json(400, { error }));

				const res = await chat(stream);

				expect(res.status, res.text).toBe(status(400));
				expect(readError(res.text)).toEqual(error);
			},
		);

		it("hides the text of a refused request that names our account", async () => {
			const error = {
				message: `Request refused for projects/${ACCOUNT}`,
				type: "invalid_request_error",
				code: "invalid_value",
			};
			await mockProvider("openai", "platform", json(400, { error }));

			const res = await chat(stream);

			expect(res.status, res.text).toBe(status(400));
			expect(readError(res.text)).toMatchObject({
				message: PLATFORM_PROVIDER_REJECTION_MESSAGE,
				type: "client_error",
				responseText: PLATFORM_PROVIDER_REJECTION_MESSAGE,
			});
			expectHidden(res.text);
		});

		it("keeps a content filter result", async () => {
			await mockProvider(
				"openai",
				"platform",
				json(400, {
					error: {
						message: "Your request was rejected by the safety system.",
						code: "moderation_blocked",
					},
				}),
			);

			const res = await chat(stream);

			expect(res.status, res.text).toBe(200);
			expect(res.text).toContain('"finish_reason":"content_filter"');
			expect(res.text).not.toContain('"error"');
		});
	});

	it.each([
		["as the first event", []],
		["after output", [OUTPUT]],
	])("keeps a request error in a stream %s", async (_, before) => {
		const error = {
			message: "Invalid value for 'messages'",
			type: "invalid_request_error",
			param: null,
			code: "invalid_value",
		};
		await mockProvider("openai", "platform", () =>
			body([...before, frame({ error })]),
		);

		const res = await chat(true);

		expect(readError(res.text)).toMatchObject({
			message: error.message,
			type: "client_error",
			code: error.code,
			responseText: JSON.stringify({ error }),
		});
	});

	const TOO_LONG = {
		message: "Your input exceeds the context window of this model",
		code: "context_length_exceeded",
	};
	const failedEvent = (error: unknown) =>
		frame({ type: "response.failed", response: { error } });

	it.each([
		["as the first event", []],
		["after output", [OUTPUT]],
	])("keeps a request error known by its code %s", async (_, before) => {
		await mockProvider("openai", "platform", () =>
			body([...before, failedEvent(TOO_LONG)]),
		);

		const res = await chat(true);

		expect(readError(res.text)).toMatchObject(TOO_LONG);
	});

	it.each([
		["as the first event", []],
		["after output", [OUTPUT]],
	])("keeps a request error known only by its type %s", async (_, before) => {
		const error = {
			message: TOO_LONG.message,
			type: TOO_LONG.code,
			code: "request_error",
		};
		await mockProvider("openai", "platform", () =>
			body([...before, frame({ error })]),
		);

		const res = await chat(true);

		expect(readError(res.text)).toMatchObject({
			message: error.message,
			code: error.code,
		});
	});

	it.each([
		["", TOO_LONG.message, TOO_LONG.message],
		[
			" when the text names our account",
			"Too long for project 123456789012",
			PLATFORM_PROVIDER_REJECTION_MESSAGE,
		],
	])("keeps the code Responses clients act on%s", async (_, sent, message) => {
		await mockProvider("openai", "platform", () =>
			body([failedEvent({ ...TOO_LONG, message: sent })]),
		);

		const res = await send("/v1/responses", {
			model: "openai/gpt-4o-mini",
			input: "hi",
			stream: true,
		});

		expect(res.text).toContain('"code":"context_length_exceeded"');
		expect(res.text).toContain(message);
		expect(res.text).not.toContain("123456789012");
	});

	it("hides a request error in a stream that names our account", async () => {
		await mockProvider("openai", "platform", () =>
			body([
				failedEvent({
					...TOO_LONG,
					message: "Too long for project 123456789012",
				}),
			]),
		);

		const res = await chat(true);

		expect(readError(res.text).message).toBe(
			PLATFORM_PROVIDER_REJECTION_MESSAGE,
		);
		expect(res.text).not.toContain("123456789012");
	});

	it.each([
		["a cut stream", undefined],
		["a closed socket", socketError()],
	])("keeps a trailing request error of %s", async (_, fault) => {
		const error = {
			code: 400,
			message: "Invalid value at 'contents'",
			status: "INVALID_ARGUMENT",
		};
		await mockProvider("openai", "platform", () =>
			body([OUTPUT, JSON.stringify({ error })], fault),
		);

		const res = await chat(true);

		expect(readError(res.text).message).toBe(error.message);
		expect(readError(res.text).responseText).toContain(error.status);
		expectHidden(res.text);
	});

	it.each([
		["a cut stream", undefined],
		["a closed socket", socketError()],
	])("knows a trailing request error of %s by its type", async (_, fault) => {
		const error = {
			type: "context_length_exceeded",
			message: "Input exceeds the context window",
		};
		await mockProvider("openai", "platform", () =>
			body([OUTPUT, JSON.stringify({ error })], fault),
		);

		const res = await chat(true);

		expect(readError(res.text).message).toBe(error.message);
	});

	it("keeps the status of a trailing request error that names our account", async () => {
		const error = {
			code: 400,
			message: "Invalid value for project 123456789012",
		};
		await mockProvider("openai", "platform", () =>
			body([OUTPUT, JSON.stringify({ error })], socketError()),
		);

		const res = await chat(true);

		expect(readError(res.text)).toMatchObject({
			message: PLATFORM_PROVIDER_REJECTION_MESSAGE,
			responseText: PLATFORM_PROVIDER_REJECTION_MESSAGE,
			details: { statusCode: 400 },
		});
	});

	describe("a refused request that quotes the customer's own names", () => {
		const IMAGE_URL = "https://img.example/projects/sketch/cat.png";
		const REQUEST = {
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: "hi" },
						{ type: "image_url", image_url: { url: IMAGE_URL } },
					],
				},
			],
			tools: [
				{
					type: "function",
					function: {
						name: "lookup",
						parameters: {
							type: "object",
							properties: { billing: { type: "text" }, api_key: {} },
						},
					},
				},
			],
		};
		const PARAM = "tools[0].function.parameters";
		const refusal = (message: string, fields?: object) => ({
			message,
			type: "invalid_request_error",
			param: PARAM,
			code: "invalid_function_parameters",
			...fields,
		});
		const FIELD = "Invalid schema: 'text' is not a type in 'billing'";
		const HIDDEN_NUMBER = "123456789012";

		const PATHS: [string, boolean, (error: object) => Response][] = [
			["a JSON answer", false, (error) => json(400, { error })() as Response],
			["a stream", true, (error) => json(400, { error })() as Response],
			["the first event", true, (error) => body([frame({ error })])],
			["a later event", true, (error) => body([OUTPUT, frame({ error })])],
			[
				"a cut stream",
				true,
				(error) => body([OUTPUT, JSON.stringify({ error })]),
			],
		];

		const ask = (stream: boolean) =>
			send("/v1/chat/completions", {
				model: "openai/gpt-4o-mini",
				stream,
				...REQUEST,
			});

		describe.each(PATHS)("in %s", (_, stream, reply) => {
			it.each([
				["a tool field", FIELD],
				["a tool field with a separator", "Invalid schema in 'api_key'"],
				["an image address", `Could not load ${IMAGE_URL}`],
			])("keeps the reason: %s", async (_name, message) => {
				await mockProvider("openai", "platform", () => reply(refusal(message)));

				const res = await ask(stream);

				const error = readError(res.text);
				expect(error).toMatchObject({
					message,
					code: "invalid_function_parameters",
				});
				expect(res.text).toContain(PARAM);
			});

			it.each([
				["a project number", `Not allowed for project ${HIDDEN_NUMBER}`],
				[
					"a project number next to a tool field",
					`${FIELD}. Not allowed for project ${HIDDEN_NUMBER}`,
				],
				["a longer project name", "Not allowed for projects/sketch-internal"],
				["a shorter project name", "Not allowed for projects/sket"],
			])("hides the text, not the code: %s", async (_name, message) => {
				await mockProvider("openai", "platform", () => reply(refusal(message)));

				const res = await ask(stream);

				expect(readError(res.text)).toMatchObject({
					message: PLATFORM_PROVIDER_REJECTION_MESSAGE,
					code: "invalid_function_parameters",
					param: PARAM,
				});
				expect(res.text).not.toContain("Not allowed");
				expect(res.text).not.toContain(HIDDEN_NUMBER);
				expect(await storedErrors()).toContain(message);
			});

			it.each(["billing_account_invalid", "org_abcdefgh12"])(
				"hides a code that speaks of our account: %s",
				async (code) => {
					await mockProvider("openai", "platform", () =>
						reply(refusal("Bad projects/internal", { code })),
					);

					const res = await ask(stream);

					expect(readError(res.text)).toMatchObject({
						message: PLATFORM_PROVIDER_REJECTION_MESSAGE,
						param: PARAM,
					});
					expect(res.text).not.toContain(code);
				},
			);

			it("hides a code and a param that name our account", async () => {
				await mockProvider("openai", "platform", () =>
					reply(
						refusal("Not allowed", {
							code: `project ${HIDDEN_NUMBER}`,
							param: "projects/internal",
						}),
					),
				);

				const res = await ask(stream);

				expect(readError(res.text)).toMatchObject({
					message: PLATFORM_PROVIDER_REJECTION_MESSAGE,
					param: null,
				});
				expect(res.text).not.toContain(HIDDEN_NUMBER);
				expect(res.text).not.toContain("projects/internal");
			});
		});

		it("keeps the reason when the connection closes after it", async () => {
			await mockProvider("openai", "platform", () =>
				body(
					[OUTPUT, JSON.stringify({ error: refusal(FIELD) })],
					socketError(),
				),
			);

			expect(readError((await ask(true)).text).message).toBe(FIELD);
		});

		it.each([
			...PATHS,
			[
				"a closed connection",
				true,
				(error) => body([OUTPUT, JSON.stringify({ error })], socketError()),
			],
			[
				"an HTTP 200",
				false,
				(error) =>
					json(200, {
						id: "cmpl-1",
						object: "chat.completion",
						created: 1,
						model: "m",
						choices: [
							{
								index: 0,
								message: { role: "assistant", content: null },
								finish_reason: "error",
								error,
							},
						],
					})() as Response,
			],
		] satisfies typeof PATHS)(
			"keeps a clean error_code next to a hidden text in %s",
			async (_, stream, reply) => {
				const details = { error_code: "check_retired", note: HIDDEN_NUMBER };
				await mockProvider("openai", "platform", () =>
					reply(refusal("Bad projects/internal", { details })),
				);

				const res = await ask(stream);

				expect(res.text).toContain(PLATFORM_PROVIDER_REJECTION_MESSAGE);
				expect(res.text).toContain('"error_code":"check_retired"');
				expect(res.text).not.toContain(HIDDEN_NUMBER);
			},
		);

		it("hides an error_code that names our account", async () => {
			const details = { error_code: "org_abcdefgh12" };
			await mockProvider(
				"openai",
				"platform",
				json(400, { error: refusal("Bad projects/internal", { details }) }),
			);

			expect((await ask(false)).text).not.toContain(details.error_code);
		});

		it("reads a long error to its end when the connection closes", async () => {
			const error = refusal(`${"x".repeat(6000)} in 'billing'`);
			const hidden = refusal(`${error.message} of project ${HIDDEN_NUMBER}`);
			const close = (sent: object) => () =>
				body([OUTPUT, JSON.stringify({ error: sent })], socketError());

			await mockProvider("openai", "platform", close(error));
			expect(readError((await ask(true)).text).message).toBe(error.message);

			vi.restoreAllMocks();
			await db.delete(tables.providerKey);
			await mockProvider("openai", "platform", close(hidden));
			const res = await ask(true);
			expect(readError(res.text)).toMatchObject({
				message: PLATFORM_PROVIDER_REJECTION_MESSAGE,
				code: "invalid_function_parameters",
			});
			expect(res.text).not.toContain(HIDDEN_NUMBER);
		});

		it("keeps the code when the connection closes after a hidden text", async () => {
			const error = refusal(`Not allowed for project ${HIDDEN_NUMBER}`);
			await mockProvider("openai", "platform", () =>
				body([OUTPUT, JSON.stringify({ error })], socketError()),
			);

			expect(readError((await ask(true)).text)).toMatchObject({
				message: PLATFORM_PROVIDER_REJECTION_MESSAGE,
				code: "invalid_function_parameters",
				param: PARAM,
			});
		});

		it("reads a long trailing error to its end", async () => {
			const error = refusal(
				`${"x".repeat(6000)} not allowed for project ${HIDDEN_NUMBER}`,
			);
			await mockProvider("openai", "platform", () =>
				body([OUTPUT, JSON.stringify({ error })]),
			);

			const res = await ask(true);

			expect(readError(res.text).message).toBe(
				PLATFORM_PROVIDER_REJECTION_MESSAGE,
			);
			expect(res.text).not.toContain(HIDDEN_NUMBER);
		});

		it.each([
			[FIELD, FIELD, "invalid_function_parameters"],
			[
				`Not allowed for project ${HIDDEN_NUMBER}`,
				PLATFORM_PROVIDER_REJECTION_MESSAGE,
				"invalid_function_parameters",
			],
		])("applies inside an HTTP 200: %s", async (sent, message, code) => {
			await mockProvider(
				"openai",
				"platform",
				json(200, {
					id: "cmpl-1",
					object: "chat.completion",
					created: 1,
					model: "m",
					choices: [
						{
							index: 0,
							message: { role: "assistant", content: null },
							finish_reason: "error",
							error: refusal(sent),
						},
					],
				}),
			);

			const res = await ask(false);

			expect(JSON.parse(res.text).choices[0].error).toMatchObject({
				message,
				code,
				param: PARAM,
			});
		});

		it.each([false, true])(
			"changes nothing on the customer's own key, stream %s",
			async (stream) => {
				const error = refusal(`Not allowed for project ${HIDDEN_NUMBER}`);
				await mockProvider("openai", "own", json(400, { error }));

				expect(readError((await ask(stream)).text)).toEqual(error);
			},
		);

		it("applies to a Messages request", async () => {
			await mockProvider(
				"openai",
				"platform",
				json(400, { error: refusal(FIELD) }),
			);

			const res = await send("/v1/messages", {
				model: "openai/gpt-4o-mini",
				max_tokens: 10,
				messages: [{ role: "user", content: "hi" }],
				tools: [
					{
						name: "lookup",
						input_schema: {
							type: "object",
							properties: { billing: { type: "text" } },
						},
					},
				],
			});

			expect(res.status, res.text).toBe(400);
			expect(res.text).toContain(FIELD);
		});

		it("judges the error of an event, not the fields around it", async () => {
			await mockProvider("openai", "platform", () =>
				body([
					frame({
						type: "response.failed",
						response: {
							project: `project ${HIDDEN_NUMBER}`,
							error: refusal(FIELD),
						},
					}),
				]),
			);

			const res = await ask(true);

			expect(readError(res.text).message).toBe(FIELD);
			expect(res.text).not.toContain(HIDDEN_NUMBER);
		});
	});

	const COMPLETION = {
		id: "cmpl-1",
		object: "chat.completion",
		created: 1,
		model: "m",
	};
	const NOTE = `Quota of ${ACCOUNT} exceeded`;
	const IN_ANSWER: [string, boolean, string, string, unknown][] = [
		[
			"a provider code",
			false,
			"minimax",
			"minimax-m3.1-flash",
			{
				...COMPLETION,
				choices: null,
				base_resp: { status_code: 1008, status_msg: NOTE },
			},
		],
		[
			"a failed choice",
			false,
			"openai",
			"gpt-4o-mini",
			{
				...COMPLETION,
				choices: [
					{
						index: 0,
						message: { role: "assistant", content: null },
						finish_reason: "error",
						error: { message: NOTE, code: 429 },
					},
				],
			},
		],
		[
			"an image error",
			false,
			"zai",
			"glm-image",
			{ error: { code: "1113", message: NOTE } },
		],
		[
			"a text error",
			true,
			"openai",
			"gpt-4o-mini",
			{ ...COMPLETION, choices: [], error: NOTE },
		],
		[
			"a provider code",
			true,
			"minimax",
			"minimax-m3.1-flash",
			{
				...COMPLETION,
				choices: [],
				base_resp: { status_code: 1008, status_msg: NOTE },
			},
		],
	];

	describe.each(IN_ANSWER)(
		"%s inside an HTTP 200, stream %s",
		(_, stream, provider, model, answer) => {
			const reply = () =>
				stream
					? body([frame(answer), OUTPUT, "data: [DONE]\n\n"])
					: json(200, answer)();

			it("is neutral on a platform key", async () => {
				await mockProvider(provider, "platform", reply);

				const res = await chat(stream, `${provider}/${model}`);

				expect(res.status, res.text).toBe(200);
				expect(res.text).toContain(PLATFORM_PROVIDER_ERROR_MESSAGE);
				expectHidden(res.text);
			});

			it("stays as it is on the customer's own key", async () => {
				await mockProvider(provider, "own", reply);

				const res = await chat(stream, `${provider}/${model}`);

				expect(res.status, res.text).toBe(200);
				expect(res.text).toContain(NOTE);
			});
		},
	);

	it("still marks a hidden provider code as a failure", async () => {
		await mockProvider(
			"minimax",
			"platform",
			json(200, {
				...COMPLETION,
				choices: null,
				base_resp: { status_code: 1008, status_msg: NOTE },
			}),
		);

		const res = await chat(false, "minimax/minimax-m3.1-flash");

		expect(JSON.parse(res.text).base_resp).toEqual({
			status_code: 1000,
			status_msg: PLATFORM_PROVIDER_ERROR_MESSAGE,
		});
	});

	it("keeps a provider code about the request inside an HTTP 200", async () => {
		const answer = {
			...COMPLETION,
			choices: null,
			base_resp: { status_code: 2013, status_msg: "invalid params" },
		};
		await mockProvider("minimax", "platform", json(200, answer));

		const res = await chat(false, "minimax/minimax-m3.1-flash");

		expect(JSON.parse(res.text).base_resp).toEqual(answer.base_resp);
	});

	it.each([
		["platform", PLATFORM_PROVIDER_ERROR_MESSAGE, "upstream_error"],
		["own", ACCOUNT_ERROR.message, "throttlingException"],
	] as const)(
		"reports a Bedrock exception in a stream on a %s key",
		async (source, message, code) => {
			await mockProvider(
				"aws-bedrock",
				source,
				() =>
					new Response(
						buildAwsEventStreamMessage("throttlingException", {
							message: ACCOUNT_ERROR.message,
						}).slice(),
						{
							headers: { "Content-Type": "application/vnd.amazon.eventstream" },
						},
					),
			);

			const res = await chat(true, "aws-bedrock/claude-sonnet-4-5");

			expect(readError(res.text)).toMatchObject({ message, code });
			if (source === "platform") {
				expectHidden(res.text);
			}
			expect(await storedErrors()).toContain(ACCOUNT);
		},
	);

	it("keeps the gateway's own message about an empty stream", async () => {
		await mockProvider(
			"openai",
			"platform",
			() =>
				new Response(null, {
					headers: { "Content-Type": "text/event-stream" },
				}),
		);

		const res = await chat(true);

		expect(readError(res.text)).toMatchObject({
			message: "No response body from provider",
			code: "missing_response_body",
		});
	});

	it("keeps the gateway's own message about an unusable answer", async () => {
		await mockProvider("openai", "platform", json(200, "[]"));

		const res = await chat(false);

		expect(res.status, res.text).toBe(502);
		expect(readError(res.text).message).toBe(
			"Failed to read response from provider: Provider response body must be a JSON object",
		);
	});

	it.each(["platform", "own"] as const)(
		"answers an error inside an HTTP 200 on a %s key without its text",
		async (source) => {
			await mockProvider("openai", source, json(200, { error: ACCOUNT_ERROR }));

			const res = await chat(false);

			expect(res.status, res.text).toBe(502);
			expect(readError(res.text).message).toBe(
				"Failed to read response from provider: Provider returned an error instead of a completion",
			);
			expectHidden(res.text);
		},
	);

	const SURFACES = [
		{
			name: "messages",
			path: "/v1/messages",
			payload: {
				model: "openai/gpt-4o-mini",
				max_tokens: 64,
				messages: [{ role: "user", content: "hi" }],
			},
		},
		{
			name: "responses",
			path: "/v1/responses",
			payload: { model: "openai/gpt-4o-mini", input: "hi" },
		},
	];

	describe.each(SURFACES)("$name", ({ path, payload }) => {
		it.each([
			["an HTTP error", false, json(503, { error: ACCOUNT_ERROR })],
			["an HTTP error", true, json(503, { error: ACCOUNT_ERROR })],
			[
				"an error after output",
				true,
				() => body([OUTPUT, frame({ error: ACCOUNT_ERROR })]),
			],
		] as [string, boolean, Reply][])(
			"answers %s (stream %s) with the neutral text",
			async (_, stream, reply) => {
				await mockProvider("openai", "platform", reply);

				const res = await send(path, { ...payload, stream });

				expect(res.text).toContain(PLATFORM_PROVIDER_ERROR_MESSAGE);
				expectHidden(res.text);
			},
		);
	});

	describe("images", () => {
		const image = () =>
			send("/v1/images/generations", {
				model: "openai/gpt-image-2",
				prompt: "a quiet lake",
			});

		it.each([
			["with", ACCOUNT_ERROR],
			["without", { ...ACCOUNT_ERROR, message: undefined }],
		])(
			"hides an error event %s a message on a platform key",
			async (_, error) => {
				await mockProvider("openai", "platform", () =>
					body([frame({ type: "error", error })]),
				);

				const res = await image();

				expect(res.status, res.text).toBe(502);
				expect(readError(res.text).message).toBe(
					PLATFORM_PROVIDER_ERROR_MESSAGE,
				);
				expectHidden(res.text);
				expect(await storedErrors()).toContain(error.message ?? PROVIDER_CODE);
			},
		);

		it.each([
			["on the customer's own key", "own", ACCOUNT_ERROR],
			[
				"about the request itself",
				"platform",
				{ message: "Invalid value for 'size'", type: "invalid_request_error" },
			],
			[
				"about the request itself, known by its type",
				"platform",
				{
					message: "Invalid input image",
					type: "image_generation_user_error",
					code: "invalid_input_image",
				},
			],
		] as const)("keeps an error event %s", async (_, source, error) => {
			await mockProvider("openai", source, () =>
				body([frame({ type: "error", error })]),
			);

			const res = await image();

			expect(res.status, res.text).toBe(502);
			expect(readError(res.text).message).toBe(error.message);
		});
	});

	const audioForm = () => {
		const form = new FormData();
		form.append("model", "xai/grok-stt-2-0");
		form.append(
			"file",
			new File([Buffer.from("MOCK_AUDIO_BYTES")], "audio.mp3", {
				type: "audio/mpeg",
			}),
		);
		return form;
	};
	const ENDPOINTS: {
		path: string;
		provider: string;
		payload: () => Record<string, unknown> | FormData;
	}[] = [
		{
			path: "/v1/moderations",
			provider: "openai",
			payload: () => ({ input: "hello" }),
		},
		{
			path: "/v1/embeddings",
			provider: "openai",
			payload: () => ({ model: "openai/text-embedding-3-small", input: "hi" }),
		},
		{
			path: "/v1/audio/speech",
			provider: "openai",
			payload: () => ({ model: "openai/tts-1", voice: "alloy", input: "Hi" }),
		},
		{
			path: "/v1/audio/transcriptions",
			provider: "xai",
			payload: audioForm,
		},
		{
			path: "/v1/ocr",
			provider: "mistral",
			payload: () => ({
				model: "mistral/mistral-ocr-latest",
				document: {
					type: "image_url",
					image_url: "https://example.com/doc.png",
				},
			}),
		},
		{
			path: "/v1/rerank",
			provider: "deepinfra",
			payload: () => ({
				model: "deepinfra/qwen3-reranker-0.6b",
				query: "query",
				documents: ["first", "second"],
			}),
		},
		{
			path: "/v1/search",
			provider: "perplexity",
			payload: () => ({ model: "perplexity/perplexity-search", query: "q" }),
		},
		{
			path: "/v1/decisions",
			provider: "openai",
			payload: () => ({
				model: "openai/gpt-6-luna-decisions",
				input: "Our integration returns 500s.",
				questions: [
					{
						type: "predicate",
						name: "urgent",
						instructions: "Is the request urgent?",
					},
				],
			}),
		},
	];

	const SOURCES: Source[] = ["platform", "own"];

	describe.each(ENDPOINTS)("$path", ({ path, provider, payload }) => {
		it.each(
			SOURCES.flatMap((source) => [
				{
					source,
					name: "a network error",
					message: "Failed to connect to provider",
					status: 502,
					error: networkError,
				},
				{
					source,
					name: "a timeout",
					message: "Upstream provider timeout",
					status: 504,
					error: () => new DOMException(NETWORK_MESSAGE, "TimeoutError"),
				},
			]),
		)(
			"answers $name on a key of type $source",
			async ({ source, message, status, error }) => {
				await mockProvider(provider, source, () => Promise.reject(error()));

				const res = await send(path, payload());

				expect(res.status, res.text).toBe(status);
				expect(readError(res.text).message).toBe(
					source === "own" ? `${message}: ${NETWORK_MESSAGE}` : message,
				);
				if (source === "platform") {
					expectHidden(res.text);
				}
				expect(await storedErrors()).toContain(NETWORK_MESSAGE);
			},
		);
	});

	describe("speech answers that fail after the headers", () => {
		const streamed = () =>
			send("/v1/audio/speech", {
				model: "openai/gpt-4o-mini-tts",
				voice: "alloy",
				input: "Hi",
				stream_format: "sse",
			});
		const synthesized = () =>
			send("/v1/audio/speech", {
				model: "alibaba/qwen-audio-3.0-tts-plus",
				voice: "longanlingxin",
				input: "Hi",
			});
		const cases = [
			{
				name: "an error event",
				provider: "openai",
				request: streamed,
				reply: () => body([frame({ type: "error", error: ACCOUNT_ERROR })]),
				platform: PLATFORM_PROVIDER_ERROR_MESSAGE,
				own: ACCOUNT_ERROR.message,
			},
			{
				name: "a lost connection",
				provider: "openai",
				request: streamed,
				reply: () => body([], networkError()),
				platform: PLATFORM_PROVIDER_ERROR_MESSAGE,
				own: NETWORK_MESSAGE,
			},
			{
				name: "a failed download",
				provider: "alibaba",
				request: synthesized,
				reply: json(200, {
					output: { audio: { url: `https://${HOST}/audio.wav` } },
				}),
				platform: "Failed to download synthesized audio",
				own: `Failed to download synthesized audio: ${NETWORK_MESSAGE}`,
			},
			{
				name: "a message in place of the audio",
				provider: "alibaba",
				request: synthesized,
				reply: json(200, { message: ACCOUNT_ERROR.message }),
				platform: PLATFORM_PROVIDER_ERROR_MESSAGE,
				own: ACCOUNT_ERROR.message,
			},
		];

		it.each(
			cases.flatMap((entry) =>
				SOURCES.map((source) => ({ ...entry, source, message: entry[source] })),
			),
		)(
			"answers $name on a key of type $source",
			async ({ source, message, provider, request, reply, own }) => {
				await mockProvider(provider, source, reply);

				const res = await request();

				expect(res.status, res.text).toBe(502);
				expect(readError(res.text)).toMatchObject({
					message,
					code: "no_audio",
				});
				if (source === "platform") {
					expectHidden(res.text);
				}
				expect(await storedErrors()).toContain(own.split(": ").at(-1));
			},
		);

		it.each([
			[
				"an error event",
				"openai",
				streamed,
				(message: string) => () =>
					body([
						frame({
							type: "error",
							error: { type: "invalid_request_error", message },
						}),
					]),
			],
			[
				"a message in place of the audio",
				"alibaba",
				synthesized,
				(message: string) => json(200, { code: "InvalidParameter", message }),
			],
		] as const)(
			"keeps the reason of a refused request: %s",
			async (_, provider, request, reply) => {
				await mockProvider(provider, "platform", reply("Input is too long"));

				const res = await request();

				expect(res.status, res.text).toBe(502);
				expect(readError(res.text)).toMatchObject({
					message: "Input is too long",
					code: "no_audio",
				});
			},
		);

		it("hides a refused request that names our account", async () => {
			await mockProvider("openai", "platform", () =>
				body([
					frame({
						type: "error",
						error: {
							type: "invalid_request_error",
							message: "Not allowed for project 123456789012",
						},
					}),
				]),
			);

			const res = await streamed();

			expect(readError(res.text).message).toBe(
				PLATFORM_PROVIDER_REJECTION_MESSAGE,
			);
		});

		it("keeps the gateway's own message about missing audio", async () => {
			await mockProvider("openai", "platform", () =>
				body([frame({ type: "speech.audio.done" })]),
			);

			const res = await streamed();

			expect(readError(res.text).message).toBe(
				"The model did not return any audio. The content may have been filtered.",
			);
		});
	});
});
