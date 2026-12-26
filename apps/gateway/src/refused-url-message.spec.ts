import { getRequestListener } from "@hono/node-server";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import {
	createAirsideGatewayFetch,
	encryptProviderKeyForStorage,
	runProviderKeySmokeTest,
	withRefusedUrlContext,
	resetVertexApiKeyProjectCache,
} from "@llmgateway/actions";
import { db, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import {
	DEFAULT_CONTENT_FILTER_SETTINGS,
	REFUSED_URL_MESSAGE,
} from "@llmgateway/shared";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";
import {
	answerRefusedUrls,
	findDifferences,
	INTERNAL_ADDRESS,
	PUBLIC_HOST,
	startFakeNetwork,
} from "@llmgateway/shared/fake-network";
import { assertSafeProviderUrl } from "@llmgateway/shared/url-safety-node";

import { app } from "./app.js";
import { resetKeyHealth } from "./lib/api-key-health.js";
import { connectUpstream } from "./realtime/connect-upstream.js";
import { RealtimeConnectError } from "./realtime/errors.js";
import { prepareRealtimeImageInput } from "./realtime/image-input.js";
import { validateRealtimeTools } from "./realtime/mcp.js";
import { createGatewayApiTestHarness } from "./test-utils/gateway-api-test-harness.js";
import { mockOpenAIServer } from "./test-utils/mock-openai-server.js";
import { clearCache, waitForLogs } from "./test-utils/test-helpers.js";

import type { RealtimePreflightResult } from "./realtime/preflight.js";
import type { ProviderModelVerificationTarget } from "@llmgateway/db";
import type { ProviderModelMapping } from "@llmgateway/models";
import type {
	FakeNetwork,
	RefusalStage,
	RefusedUrlCase,
} from "@llmgateway/shared/fake-network";

const TOKEN = "refused-url-token";
const PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	"base64",
);

/** The gateway only checks the URL and hands it to the provider. */
const PASSED_ON: RefusalStage[] = ["text", "lookup"];
/** The gateway checks the URL and requests it. */
const REQUESTED: RefusalStage[] = ["text", "lookup", "request", "rebind"];

interface Payload {
	path: string;
	provider: string;
	body: Record<string, unknown> | (() => FormData);
}

const send = async (path: string, body: Payload["body"], fallback = false) => {
	const form = typeof body === "function" ? body() : null;
	return await app.request(path, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${TOKEN}`,
			...(!fallback && { "x-no-fallback": "true" }),
			...(!form && { "Content-Type": "application/json" }),
		},
		body: form ?? JSON.stringify(body),
	});
};

const form = (fields: Record<string, string | File>) => () => {
	const data = new FormData();
	for (const [name, value] of Object.entries(fields)) {
		data.append(name, value);
	}
	return data;
};

const video = (model: string, fields: Record<string, unknown>) => ({
	path: "/v1/videos",
	provider: model.split("/")[0],
	body: {
		model,
		prompt: "A quiet lake",
		size: "1280x720",
		seconds: 5,
		...fields,
	},
});

const IMAGE_ANSWER = {
	candidates: [
		{
			content: {
				role: "model",
				parts: [
					{
						inlineData: { mimeType: "image/png", data: PNG.toString("base64") },
					},
				],
			},
			finishReason: "STOP",
		},
	],
};
const INLINE_IMAGE = {
	image_url: `data:image/png;base64,${PNG.toString("base64")}`,
};
const audioFile = () => new File(["audio"], "a.mp3", { type: "audio/mpeg" });

const CONTENT_ROUTES: {
	name: string;
	stages: RefusalStage[];
	videoSafety?: boolean;
	payload: (url: string) => Payload;
}[] = [
	{
		name: "an audio URL",
		stages: PASSED_ON,
		payload: (url) => ({
			path: "/v1/audio/transcriptions",
			provider: "google-ai-studio",
			body: form({ model: "gemini-transcribe-1", url }),
		}),
	},
	{
		name: "a video image the provider requests",
		stages: PASSED_ON,
		payload: (url) =>
			video("atlascloud/kling-v3-0", { image: { image_url: url } }),
	},
	{
		name: "a reference video",
		stages: PASSED_ON,
		payload: (url) =>
			video("atlascloud/kling-v3-0-omni", {
				reference_videos: [url],
				audio: false,
			}),
	},
	{
		name: "a reference video of another provider",
		stages: PASSED_ON,
		payload: (url) =>
			video("google-ai-studio/gemini-omni-1.1-flash", {
				reference_videos: [url],
			}),
	},
	{
		name: "a source video",
		stages: PASSED_ON,
		payload: (url) =>
			video("google-ai-studio/gemini-omni-1.1-flash", {
				video: url,
				video_task: "edit",
			}),
	},
	{
		name: "a reference video with video safety on",
		stages: PASSED_ON,
		videoSafety: true,
		payload: (url) =>
			video("bytedance/seedance-2-0", { reference_videos: [url] }),
	},
	{
		name: "a reference audio",
		stages: PASSED_ON,
		payload: (url) =>
			video("atlascloud/veed-fabric-1-0", {
				size: "854x480",
				input_reference: INLINE_IMAGE,
				reference_audios: [url],
			}),
	},
	{
		name: "a video image the gateway requests",
		stages: REQUESTED,
		payload: (url) =>
			video("bytedance/seedance-2-0", {
				reference_images: [{ image_url: url }],
			}),
	},
	{
		name: "a chat image",
		stages: REQUESTED,
		payload: (url) => ({
			path: "/v1/chat/completions",
			provider: "google-ai-studio",
			body: {
				model: "google-ai-studio/gemini-3.8-flash",
				messages: [
					{
						role: "user",
						content: [{ type: "image_url", image_url: { url } }],
					},
				],
			},
		}),
	},
	{
		name: "an image to edit",
		stages: REQUESTED,
		payload: (url) => ({
			path: "/v1/images/edits",
			provider: "google-ai-studio",
			body: {
				model: "google-ai-studio/gemini-3.1-flash-image",
				prompt: "Add a boat",
				images: [{ image_url: url }],
			},
		}),
	},
	{
		name: "an image to decide on",
		stages: REQUESTED,
		payload: (url) => ({
			path: "/v1/decisions",
			provider: "google-ai-studio",
			body: {
				model: "google-ai-studio/gemini-decision-2",
				input: [
					{
						role: "user",
						content: [{ type: "input_image", image_url: url }],
					},
				],
				questions: [
					{ type: "predicate", name: "lake", instructions: "Is it a lake?" },
				],
			},
		}),
	},
];

const CHAT = {
	path: "/v1/chat/completions",
	provider: "openai",
	body: {
		model: "openai/gpt-4o-mini",
		messages: [{ role: "user", content: "hi" }],
	},
};

/** Tokens the mock provider accepts. */
const PROVIDER_TOKENS = ["vertex-test-token", "google-test-key"];

const VERTEX_CHAT = {
	...CHAT,
	provider: "google-vertex",
	body: { ...CHAT.body, model: "google-vertex/gemini-3.5-flash" },
};

const BASE_URL_ROUTES: [string, Payload][] = [
	["chat", CHAT],
	["a chat stream", { ...CHAT, body: { ...CHAT.body, stream: true } }],
	["chat on a key that names its project", VERTEX_CHAT],
	[
		"messages",
		{ ...CHAT, path: "/v1/messages", body: { ...CHAT.body, max_tokens: 10 } },
	],
	[
		"responses",
		{
			...CHAT,
			path: "/v1/responses",
			body: { model: "openai/gpt-4o-mini", input: "hi" },
		},
	],
	[
		"embeddings",
		{
			path: "/v1/embeddings",
			provider: "openai",
			body: { model: "openai/text-embedding-3-small", input: "hi" },
		},
	],
	[
		"moderations",
		{
			path: "/v1/moderations",
			provider: "openai",
			body: { model: "openai/openai-moderation", input: "hi" },
		},
	],
	[
		"rerank",
		{
			path: "/v1/rerank",
			provider: "cohere",
			body: {
				model: "cohere/rerank-v5.0-fast",
				query: "lake",
				documents: ["a lake", "a boat"],
			},
		},
	],
	[
		"ocr",
		{
			path: "/v1/ocr",
			provider: "mistral",
			body: {
				model: "mistral-ocr-latest",
				document: {
					type: "document_url",
					document_url: "data:application/pdf;base64,JVBERi0=",
				},
			},
		},
	],
	[
		"search",
		{
			path: "/v1/search",
			provider: "perplexity",
			body: { model: "perplexity/perplexity-search", query: "lake" },
		},
	],
	[
		"decisions",
		{
			path: "/v1/decisions",
			provider: "openai",
			body: {
				model: "openai/gpt-6-luna-decisions",
				input: "A lake",
				questions: [
					{ type: "predicate", name: "lake", instructions: "Is it a lake?" },
				],
			},
		},
	],
	[
		"speech",
		{
			path: "/v1/audio/speech",
			provider: "openai",
			body: { model: "openai/gpt-4o-mini-tts", voice: "alloy", input: "Hi" },
		},
	],
	[
		"transcriptions",
		{
			path: "/v1/audio/transcriptions",
			provider: "xai",
			body: form({ model: "grok-stt-2-0", file: audioFile() }),
		},
	],
	[
		"image generations",
		{
			path: "/v1/images/generations",
			provider: "google-ai-studio",
			body: {
				model: "google-ai-studio/gemini-3.1-flash-image",
				prompt: "a quiet lake",
			},
		},
	],
	["videos", video("bytedance/seedance-2-0", {})],
];

/** A response without what differs between two equal requests. */
async function readAnswer(response: Response) {
	const id = response.headers.get("x-request-id");
	const text = await response.text();
	const headers = Object.fromEntries(
		[...response.headers].filter(
			([name]) => !/^(x-request-id|(x-)?ratelimit.*)$/.test(name),
		),
	);
	const body = (id ? text.replaceAll(id, "<id>") : text)
		.replace(/"(id|requestId|request_id)":"[^"]*"/g, '"$1":"<id>"')
		.replace(/"(created|created_at)":\d+/g, '"$1":0');
	return { status: response.status, headers, body };
}

/** What a realtime session sets around both checks. */
const REALTIME = { organizationId: "org-id", route: "/v1/realtime" };

describe("one message for refused URLs", () => {
	const harness = createGatewayApiTestHarness();
	let network: FakeNetwork;
	let requests = 0;

	const mockProvider = getRequestListener(mockOpenAIServer.fetch, {
		overrideGlobalObjects: false,
	});

	beforeAll(async () => {
		// The public host serves an image, and the mock provider for the rest.
		network = await startFakeNetwork((request, response) => {
			if (request.url?.startsWith("/file")) {
				response.writeHead(200, { "content-type": "image/png" });
				response.end(PNG);
				return;
			}
			requests++;
			// The mock provider only writes text.
			if (request.url?.includes("-image:generateContent")) {
				response.writeHead(200, { "content-type": "application/json" });
				response.end(JSON.stringify(IMAGE_ANSWER));
				return;
			}
			void mockProvider(request, response);
		});
	});

	afterAll(async () => {
		await network.close();
	});

	beforeEach(async () => {
		network.reset();
		for (const name of Object.keys(process.env)) {
			if (name.startsWith("LLM_")) {
				vi.stubEnv(name, "");
			}
		}
		vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "false");
		vi.stubEnv("GATEWAY_SPEND_TIER_0_VIDEO_INFLIGHT_LIMIT", "0");
		await db.insert(tables.apiKey).values({
			id: "refused-url-api-key",
			...hashApiKeyForStorage(TOKEN),
			projectId: "project-id",
			description: "Refused URL test key",
			createdBy: "user-id",
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	async function saveKey(provider: string, baseUrl: string, count = 1) {
		await db.delete(tables.providerKey);
		for (let index = 0; index < count; index++) {
			const id = `refused-url-${provider}-${index}`;
			await db.insert(tables.providerKey).values({
				id,
				provider,
				organizationId: "org-id",
				baseUrl,
				...encryptProviderKeyForStorage(PROVIDER_TOKENS[index], id, "org-id"),
			});
		}
		await clearCache();
	}

	/** Every case gets the first answer, and one line of our own log. */
	async function expectOneAnswer(
		stages: RefusalStage[],
		path: string,
		request: (testCase: RefusedUrlCase) => Promise<unknown>,
	) {
		const lines: Record<string, unknown> = {};
		const answers = await answerRefusedUrls(
			network,
			stages,
			path,
			async (testCase) => {
				resetKeyHealth();
				resetVertexApiKeyProjectCache();
				const warn = vi.spyOn(logger, "warn");
				const answer = await request(testCase);
				lines[testCase.name] = warn.mock.calls
					.filter(([message]) => message === "Refused a URL")
					.map(([, details]) => details);
				warn.mockRestore();
				return answer;
			},
		);
		expect(answers.length).toBeGreaterThan(7);
		expect(findDifferences(answers)).toEqual([]);
		for (const { name, url, connections } of answers) {
			// Only the redirect needs a request to be seen.
			if (!name.includes("redirect")) {
				expect(connections, name).toEqual([]);
			}
			expect(lines[name], name).toEqual([
				expect.objectContaining({
					host: new URL(url).hostname,
					reason: expect.any(String),
					organizationId: "org-id",
					route: expect.any(String),
				}),
			]);
		}
		return answers[0].answer;
	}

	/** The rows of the customer's log, without what each request differs in. */
	async function readLogErrors(count: number) {
		return (await waitForLogs(count)).map((log) => ({
			errorDetails: log.errorDetails,
			finishReason: log.finishReason,
			unifiedFinishReason: log.unifiedFinishReason,
			routingMetadata: JSON.stringify(log.routingMetadata).replace(
				/"logId":"[^"]*"/g,
				'"logId":"<id>"',
			),
		}));
	}

	it.each(CONTENT_ROUTES)(
		"answers the same for $name",
		async ({ stages, payload, videoSafety }) => {
			if (videoSafety) {
				vi.stubEnv("LLM_MODERATION_URL", harness.mockServerUrl);
				await harness.setContentFilterSettings({
					videoSafety: {
						...DEFAULT_CONTENT_FILTER_SETTINGS.videoSafety,
						enabled: true,
					},
				});
			}
			await saveKey(payload("").provider, `https://${PUBLIC_HOST}`);
			const answer = await expectOneAnswer(stages, "/file", async ({ url }) => {
				const { path, body } = payload(url);
				return await readAnswer(await send(path, body));
			});
			expect(answer).toMatchObject({ status: 400 });
		},
	);

	it.each(CONTENT_ROUTES)("accepts a public URL for $name", async (route) => {
		const { path, provider, body } = route.payload(
			`https://${PUBLIC_HOST}/file`,
		);
		await saveKey(provider, `https://${PUBLIC_HOST}`);
		const response = await send(path, body);
		expect({ status: response.status, text: await response.text() }).toEqual({
			status: 200,
			text: expect.any(String),
		});
	});

	it.each(BASE_URL_ROUTES)(
		"answers the same for a base URL in %s",
		async (_name, { path, provider, body }) => {
			await expectOneAnswer(REQUESTED, "", async ({ stage, url }) => {
				await db.delete(tables.log);
				await saveKey(provider, url);
				if (stage === "rebind") {
					// The name was fine when the key was saved.
					await assertSafeProviderUrl(url);
				}
				const answer = await readAnswer(await send(path, body));
				// A video request that could not be sent has no log row.
				const logs = await readLogErrors(path === "/v1/videos" ? 0 : 1);
				return { answer, logs };
			});
		},
	);

	it.each(BASE_URL_ROUTES)(
		"requests a public base URL in %s",
		async (_name, { path, provider, body }) => {
			requests = 0;
			await saveKey(provider, `https://${PUBLIC_HOST}`);
			const response = await send(path, body);
			expect({ status: response.status, text: await response.text() }).toEqual({
				status: 200,
				text: expect.any(String),
			});
			expect(requests).toBeGreaterThan(0);
		},
	);

	it.each([false, true])(
		"answers the same for a base URL with fallback on, stream: %s",
		async (stream) => {
			const answers = await answerRefusedUrls(
				network,
				["text", "lookup", "request"],
				"",
				async ({ url }) => {
					resetKeyHealth();
					await db.delete(tables.log);
					await saveKey(CHAT.provider, url);
					const body = { ...CHAT.body, stream };
					const answer = await readAnswer(await send(CHAT.path, body, true));
					return { answer, logs: await readLogErrors(1) };
				},
			);
			expect(answers.length).toBeGreaterThan(7);
			expect(findDifferences(answers)).toEqual([]);
		},
	);

	it("connects to no refused base URL when it retries on another key", async () => {
		const attempts: number[] = [];
		const answers = await answerRefusedUrls(
			network,
			["text", "lookup"],
			"",
			async ({ url }) => {
				resetKeyHealth();
				resetVertexApiKeyProjectCache();
				await db.delete(tables.log);
				await saveKey(VERTEX_CHAT.provider, url, 2);
				const response = await send(VERTEX_CHAT.path, VERTEX_CHAT.body, true);
				attempts.push(
					(await waitForLogs(1))[0].routingMetadata?.routing?.length ?? 0,
				);
				return await readAnswer(response);
			},
		);
		expect(findDifferences(answers)).toEqual([]);
		expect(Math.min(...attempts)).toBe(2);
		expect(answers.flatMap(({ connections }) => connections)).toEqual([]);
	});

	it("requests any base URL with the guard off", async () => {
		vi.stubEnv("ALLOW_INSECURE_PROVIDER_URLS", "true");
		for (const url of [
			"https://internal-service.example",
			`https://${INTERNAL_ADDRESS}`,
		]) {
			await saveKey(CHAT.provider, url);
			expect((await send(CHAT.path, CHAT.body)).status, url).toBe(200);
		}
		await saveKey(CHAT.provider, harness.mockServerUrl);
		expect((await send(CHAT.path, CHAT.body)).status).toBe(200);
	});

	it("answers the same for a key test through the gateway", async () => {
		vi.stubEnv("AIRSIDE_GATEWAY_API_KEY", TOKEN);
		vi.stubEnv("GATEWAY_URL", "https://gateway.example");
		const request = globalThis.fetch;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) =>
			new URL(input instanceof Request ? input.url : input).hostname ===
			"gateway.example"
				? await app.request(input, init)
				: await request(input, init),
		);
		const target = {
			providerId: "openai",
			modelName: "listed-model",
			externalId: "listed-deployment",
			apiFormat: "openai-chat-completions",
			streaming: true,
			vision: false,
			audio: false,
			tools: false,
			jsonOutput: false,
			jsonOutputSchema: false,
			reasoning: false,
			reasoningMaxTokens: false,
			reasoningEfforts: null,
			webSearch: false,
		} satisfies ProviderModelVerificationTarget;
		const onInfrastructureError = vi.fn();
		const test = (baseUrl: string) =>
			runProviderKeySmokeTest({
				target,
				token: "provider-token",
				baseUrl,
				skipEnvVars: true,
				fetchImplementation: createAirsideGatewayFetch({
					runId: "refused-url-run",
					target,
					pricing: { inputPrice: "0.000001", outputPrice: "0.000002" },
					onInfrastructureError,
				}),
			});
		const answers = await answerRefusedUrls(network, REQUESTED, "", ({ url }) =>
			test(url),
		);
		expect(answers[0].answer).toBe(REFUSED_URL_MESSAGE);
		expect(findDifferences(answers)).toEqual([]);
		expect(await test(`https://${PUBLIC_HOST}`)).toBeNull();
		expect(onInfrastructureError).not.toHaveBeenCalled();
	});

	it("answers the same for a realtime base URL", async () => {
		const answer = await expectOneAnswer(
			["text", "lookup", "request"],
			"",
			async ({ url }) => {
				const error: unknown = await connectUpstream({
					match: {
						modelId: "gpt-realtime",
						modelDef: { id: "gpt-realtime" },
						mapping: { providerId: "azure", externalId: "gpt-realtime" },
					},
					providerKey: { baseUrl: url, options: {} },
					upstreamToken: "local-fixture",
					configIndex: 0,
					usedMode: "api-keys",
					organization: { id: "org-id" },
				} as unknown as RealtimePreflightResult).catch(
					(reason: unknown) => reason,
				);
				return error instanceof RealtimeConnectError
					? { status: error.status, code: error.code, message: error.message }
					: String(error);
			},
		);
		expect(answer).toMatchObject({ status: 400, code: "invalid_base_url" });
	});

	it("answers the same for a realtime MCP server URL", async () => {
		const answer = await expectOneAnswer(PASSED_ON, "", ({ url }) =>
			withRefusedUrlContext(REALTIME, () =>
				validateRealtimeTools(
					[{ type: "mcp", server_label: "tools", server_url: url }],
					"openai",
					new AbortController().signal,
				),
			),
		);
		expect(answer).toMatchObject({ code: "invalid_mcp_url" });
		expect(
			await validateRealtimeTools(
				[
					{
						type: "mcp",
						server_label: "tools",
						server_url: `https://login:word@${PUBLIC_HOST}`,
					},
				],
				"openai",
				new AbortController().signal,
			),
		).toEqual(answer);
	});

	it("answers the same for a realtime image", async () => {
		const answer = await expectOneAnswer(REQUESTED, "/file", ({ url }) =>
			withRefusedUrlContext(REALTIME, () =>
				prepareRealtimeImageInput(
					[
						{
							type: "message",
							content: [{ type: "input_image", image_url: url }],
						},
					],
					{
						providerId: "azure",
						externalId: "gpt-realtime",
						streaming: true,
						realtime: true,
						vision: true,
						imageInputPrice: "0.8e-6",
						cachedImageInputPrice: "0.08e-6",
					} as ProviderModelMapping,
					new AbortController().signal,
				),
			),
		);
		expect(answer).toMatchObject({ code: "invalid_image_url" });
	});
});
