import { describe, expect, test, vi } from "vitest";

import { app } from "@/app.js";
import { isTrackedKeyHealthy } from "@/lib/api-key-health.js";
import { createGatewayApiTestHarness } from "@/test-utils/gateway-api-test-harness.js";
import {
	getLastDashScopeSpeechInput,
	getLastElevenLabsVoiceId,
	getLastGoogleSpeechPart,
} from "@/test-utils/mock-openai-server.js";
import { waitForLogs } from "@/test-utils/test-helpers.js";

import { encryptProviderKeyForStorage } from "@llmgateway/actions";
import { cdb, db, eq, tables } from "@llmgateway/db";
import { logger } from "@llmgateway/logger";
import { hashApiKeyForStorage } from "@llmgateway/shared/api-key-hash";

describe("speech", () => {
	const harness = createGatewayApiTestHarness();

	async function seedKeys(
		token: string,
		apiKeyId: string,
		provider:
			| "google-ai-studio"
			| "google-vertex"
			| "openai"
			| "azure"
			| "elevenlabs"
			| "alibaba"
			| "groq"
			| "together-ai"
			| "deepinfra"
			| "mistral" = "google-ai-studio",
	) {
		await db.insert(tables.apiKey).values({
			id: apiKeyId,
			...hashApiKeyForStorage(token),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});
		const providerToken =
			provider === "openai" || provider === "azure"
				? `${provider}-test-key`
				: provider === "elevenlabs"
					? "elevenlabs-test-key"
					: provider === "alibaba"
						? "alibaba-test-key"
						: "google-test-key";
		await db.insert(tables.providerKey).values({
			id: `provider-key-${provider}-${apiKeyId}`,
			...encryptProviderKeyForStorage(
				providerToken,
				`provider-key-${provider}-${apiKeyId}`,
				"org-id",
			),
			provider,
			organizationId: "org-id",
			baseUrl: harness.mockServerUrl,
			...(provider === "google-vertex"
				? { options: { google_vertex_project_id: "test-project" } }
				: {}),
		});
	}

	test.each([
		["google-ai-studio", "gemini-2.5-flash-preview-tts", "Kore"],
		["alibaba", "qwen-audio-3.0-tts-plus", "longanlingxin"],
	] as const)(
		"includes buffered audio reads in %s latency",
		async (provider, model, voice) => {
			await seedKeys("real-token-speech-wav", "token-id-speech-wav", provider);
			const res = await app.request("/v1/audio/speech", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token-speech-wav",
				},
				body: JSON.stringify({ model, voice, input: "TRIGGER_DELAYED_AUDIO" }),
			});
			expect(res.status).toBe(200);
			await res.arrayBuffer();
			const [entry] = await waitForLogs(1);
			expect(entry.duration).toBeGreaterThanOrEqual(340);
		},
	);

	test.each([
		["google-ai-studio", "gemini-2.5-flash-preview-tts", "Kore"],
		["openai", "tts-1", "alloy"],
	] as const)(
		"keeps embedded speech request errors out of %s downtime",
		async (provider, model, voice) => {
			await seedKeys("real-token-speech-wav", "token-id-speech-wav", provider);
			const spy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
				Response.json({
					error: { type: "invalid_request_error", message: "Invalid input" },
				}),
			);
			try {
				const res = await app.request("/v1/audio/speech", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: "Bearer real-token-speech-wav",
					},
					body: JSON.stringify({ model, voice, input: "Hello" }),
				});
				expect(res.status).toBe(400);
				expect(await res.json()).toMatchObject({
					error: { type: "invalid_request_error" },
				});
				const [entry] = await waitForLogs(1);
				expect(entry.unifiedFinishReason).toBe("client_error");
				expect(Number(entry.cost)).toBe(0);
			} finally {
				spy.mockRestore();
			}
		},
	);

	test.each([
		{ bytes: [0x3c, 0x61, 0x20, 0x00, 0xff, 0xff] },
		{ bytes: [0x3c, 0x61, 0x3e, 0x20, 0xff, 0xff] },
		{ bytes: [...Buffer.from("<a>".padEnd(64)), 0xff, 0xff] },
	])(
		"Google PCM with an HTML-like first sample remains intact: $bytes",
		async ({ bytes }) => {
			await seedKeys("real-token-speech-wav", "token-id-speech-wav");
			const pcm = Buffer.from(bytes);
			const spy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
				Response.json({
					candidates: [
						{
							finishReason: "STOP",
							content: {
								parts: [
									{
										inlineData: {
											mimeType: "audio/pcm",
											data: pcm.toString("base64"),
										},
									},
								],
							},
						},
					],
				}),
			);
			try {
				const response = await app.request("/v1/audio/speech", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: "Bearer real-token-speech-wav",
					},
					body: JSON.stringify({
						model: "gemini-2.5-flash-preview-tts",
						voice: "Kore",
						input: "Hello",
						response_format: "pcm",
					}),
				});
				expect(response.status).toBe(200);
				expect(Buffer.from(await response.arrayBuffer())).toEqual(pcm);
				const [entry] = await waitForLogs(1);
				expect(entry.hasError).toBe(false);
			} finally {
				spy.mockRestore();
			}
		},
	);

	test.each([
		"!!!",
		"AA!!",
		"A",
		"AA=",
		"   ",
		Buffer.from("<html>Unavailable</html>").toString("base64"),
		Buffer.from("<html>Erreur système</html>", "latin1").toString("base64"),
		Buffer.from(
			JSON.stringify({ error: "upstream \uFFFD unavailable" }),
		).toString("base64"),
		Buffer.from("<div>Erreur système</div>", "latin1").toString("base64"),
		Buffer.from("<h1>Erreur système</h1>", "latin1").toString("base64"),
	])("rejects invalid Google audio before billing: %s", async (data) => {
		await seedKeys("real-token-speech-wav", "token-id-speech-wav");
		const spy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
			Response.json({
				candidates: [
					{
						finishReason: "STOP",
						content: {
							parts: [{ inlineData: { mimeType: "audio/pcm", data } }],
						},
					},
				],
				usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 42 },
			}),
		);
		try {
			const response = await app.request("/v1/audio/speech", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token-speech-wav",
				},
				body: JSON.stringify({
					model: "gemini-2.5-flash-preview-tts",
					voice: "Kore",
					input: "Hello",
				}),
			});
			expect(response.status).toBe(500);
			expect(await response.json()).toMatchObject({
				error: { code: "no_audio", type: "upstream_error" },
			});
			const [entry] = await waitForLogs(1);
			expect(entry).toMatchObject({
				hasError: true,
				unifiedFinishReason: "upstream_error",
				completionTokens: null,
			});
			expect(entry.routingMetadata?.routing?.at(-1)?.succeeded).toBe(false);
			expect(Number(entry.cost)).toBe(0);
		} finally {
			spy.mockRestore();
		}
	});

	test.each([
		["TRIGGER_NO_AUDIO", "upstream_error"],
		["TRIGGER_SAFETY", "content_filter"],
	])("classifies Google speech without audio: %s", async (input, reason) => {
		await seedKeys("real-token-speech-wav", "token-id-speech-wav");
		const res = await app.request("/v1/audio/speech", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-speech-wav",
			},
			body: JSON.stringify({
				model: "gemini-2.5-flash-preview-tts",
				voice: "Kore",
				input,
			}),
		});
		expect(res.status).toBe(500);
		expect(await res.json()).toMatchObject({ error: { code: "no_audio" } });
		const [entry] = await waitForLogs(1);
		expect(entry.unifiedFinishReason).toBe(reason);
		expect(entry.routingMetadata?.routing?.at(-1)).toMatchObject({
			error_type: reason,
			succeeded: false,
		});
	});

	test("/v1/audio/speech returns a WAV file", async () => {
		await seedKeys("real-token-speech-wav", "token-id-speech-wav");

		const res = await app.request("/v1/audio/speech", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-speech-wav",
			},
			body: JSON.stringify({
				model: "gemini-2.5-flash-preview-tts",
				input: "Hello there",
				voice: "Kore",
			}),
		});

		expect(res.status).toBe(200);
		expect(res.headers.get("Content-Type")).toBe("audio/wav");

		const bytes = Buffer.from(await res.arrayBuffer());
		// Minimal WAV header: "RIFF"...."WAVE"
		expect(bytes.subarray(0, 4).toString("ascii")).toBe("RIFF");
		expect(bytes.subarray(8, 12).toString("ascii")).toBe("WAVE");
		// 44-byte header + 16 bytes of mock PCM payload.
		expect(bytes.length).toBe(44 + 16);

		const logs = await waitForLogs(1);
		const log = logs.find(
			(l) => l.usedModel === "google-ai-studio/gemini-2.5-flash-preview-tts",
		);
		expect(log).toBeDefined();
		expect(log?.hasError).toBe(false);
		expect(log?.finishReason).toBe("stop");
		expect(log?.promptTokens).toBe("5");
		expect(log?.completionTokens).toBe("42");
		// 42 audio output tokens * $10/1M.
		expect(Number(log?.outputCost)).toBeCloseTo(42 * 10e-6, 10);
	});

	test("/v1/audio/speech does not persist payload when retention is disabled", async () => {
		await db
			.update(tables.organization)
			.set({ retentionLevel: "none" })
			.where(eq(tables.organization.id, "org-id"));

		await seedKeys(
			"real-token-speech-retention-none",
			"token-id-speech-retention-none",
		);

		const res = await app.request("/v1/audio/speech", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-speech-retention-none",
			},
			body: JSON.stringify({
				model: "gemini-2.5-flash-preview-tts",
				input: "secret retention payload",
				voice: "Kore",
			}),
		});

		expect(res.status).toBe(200);

		const logs = await waitForLogs(1);
		const log = logs.find(
			(l) => l.usedModel === "google-ai-studio/gemini-2.5-flash-preview-tts",
		);
		expect(log).toBeDefined();
		expect(log?.hasError).toBe(false);
		expect(log?.finishReason).toBe("stop");
		// Payload never reaches the database for a non-retaining org.
		expect(log?.messages).toBeNull();
		expect(log?.content).toBeNull();
		expect(log?.reasoningContent).toBeNull();
	});

	test("/v1/audio/speech returns raw PCM when requested", async () => {
		await seedKeys("real-token-speech-pcm", "token-id-speech-pcm");

		const res = await app.request("/v1/audio/speech", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-speech-pcm",
			},
			body: JSON.stringify({
				model: "gemini-2.5-flash-preview-tts",
				input: "Hello there",
				response_format: "pcm",
			}),
		});

		expect(res.status).toBe(200);
		expect(res.headers.get("Content-Type")).toBe("audio/pcm");
		const bytes = Buffer.from(await res.arrayBuffer());
		expect(bytes.length).toBe(16);
	});

	test("/v1/audio/speech rejects unsupported response_format", async () => {
		await seedKeys("real-token-speech-mp3", "token-id-speech-mp3");

		const res = await app.request("/v1/audio/speech", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-speech-mp3",
			},
			body: JSON.stringify({
				model: "gemini-2.5-flash-preview-tts",
				input: "Hello there",
				response_format: "mp3",
			}),
		});

		expect(res.status).toBe(400);
		const json = await res.json();
		expect(JSON.stringify(json)).toContain("Unsupported response_format");
	});

	test("/v1/audio/speech returns 400 for unknown model", async () => {
		await seedKeys("real-token-speech-unknown", "token-id-speech-unknown");

		const res = await app.request("/v1/audio/speech", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-speech-unknown",
			},
			body: JSON.stringify({
				model: "not-a-real-tts-model",
				input: "Hello there",
			}),
		});

		expect(res.status).toBe(400);
		const json = await res.json();
		expect(JSON.stringify(json)).toContain("Speech generation model not found");
	});

	test("/v1/audio/speech rejects unsupported voice with 400", async () => {
		await seedKeys("real-token-speech-voice", "token-id-speech-voice");

		const res = await app.request("/v1/audio/speech", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-speech-voice",
			},
			body: JSON.stringify({
				model: "gemini-2.5-flash-preview-tts",
				input: "Hello there",
				voice: "not-a-real-voice",
			}),
		});

		expect(res.status).toBe(400);
		const json = await res.json();
		expect(JSON.stringify(json)).toContain("Unsupported voice");
	});

	test("/v1/audio/speech rejects coding-plan personal orgs with 403", async () => {
		await seedKeys("real-token-speech-coding", "token-id-speech-coding");
		await harness.setDevPlan({ devPlan: "pro" });

		const res = await app.request("/v1/audio/speech", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-speech-coding",
			},
			body: JSON.stringify({
				model: "gemini-2.5-flash-preview-tts",
				input: "Hello there",
			}),
		});

		expect(res.status).toBe(403);
		const json = await res.json();
		expect(JSON.stringify(json)).toContain(
			"Speech generation is not available for coding plans",
		);
	});

	test("/v1/audio/speech credits mode requires credits", async () => {
		await harness.setProjectMode("credits");
		await harness.setOrganizationCredits("0");
		await db
			.update(tables.organization)
			.set({ retentionLevel: "none" })
			.where(eq(tables.organization.id, "org-id"));

		await db.insert(tables.apiKey).values({
			id: "token-id-speech-no-credits",
			...hashApiKeyForStorage("real-token-speech-no-credits"),
			projectId: "project-id",
			description: "Test API Key",
			createdBy: "user-id",
		});

		const res = await app.request("/v1/audio/speech", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-speech-no-credits",
			},
			body: JSON.stringify({
				model: "gemini-2.5-flash-preview-tts",
				input: "Hello there",
			}),
		});

		expect(res.status).toBe(402);
		const json = await res.json();
		expect(JSON.stringify(json)).toContain("has insufficient credits");
	});

	test("/v1/audio/speech accepts chat plan credits in credits mode", async () => {
		const originalApiKey = process.env.LLM_GOOGLE_AI_STUDIO_API_KEY;
		const originalBaseUrl = process.env.LLM_GOOGLE_AI_STUDIO_BASE_URL;
		process.env.LLM_GOOGLE_AI_STUDIO_API_KEY = "google-env-key";
		process.env.LLM_GOOGLE_AI_STUDIO_BASE_URL = harness.mockServerUrl;
		try {
			await harness.setProjectMode("credits");
			await harness.setOrganizationCredits("0");
			await db
				.update(tables.organization)
				.set({
					retentionLevel: "none",
					chatPlan: "starter",
					chatPlanCreditsLimit: "18",
					chatPlanCreditsUsed: "0.65",
				})
				.where(eq(tables.organization.id, "org-id"));

			await db.insert(tables.apiKey).values({
				id: "token-id-speech-chat-plan",
				...hashApiKeyForStorage("real-token-speech-chat-plan"),
				projectId: "project-id",
				description: "Test API Key",
				createdBy: "user-id",
			});

			const res = await app.request("/v1/audio/speech", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token-speech-chat-plan",
					"x-source": "lounge.llmgateway.io",
				},
				body: JSON.stringify({
					model: "gemini-2.5-flash-preview-tts",
					input: "Hello there",
					voice: "Kore",
				}),
			});

			expect(res.status).toBe(200);
			expect(res.headers.get("Content-Type")).toBe("audio/wav");
		} finally {
			if (originalApiKey !== undefined) {
				process.env.LLM_GOOGLE_AI_STUDIO_API_KEY = originalApiKey;
			} else {
				delete process.env.LLM_GOOGLE_AI_STUDIO_API_KEY;
			}
			if (originalBaseUrl !== undefined) {
				process.env.LLM_GOOGLE_AI_STUDIO_BASE_URL = originalBaseUrl;
			} else {
				delete process.env.LLM_GOOGLE_AI_STUDIO_BASE_URL;
			}
		}
	});

	test("/v1/audio/speech supports a projectless managed Vertex API key", async () => {
		const originalGoogleCloudProject = process.env.LLM_GOOGLE_CLOUD_PROJECT;
		delete process.env.LLM_GOOGLE_CLOUD_PROJECT;
		try {
			await db.insert(tables.apiKey).values({
				id: "token-id-speech-vertex",
				...hashApiKeyForStorage("real-token-speech-vertex"),
				projectId: "project-id",
				description: "Test API Key",
				createdBy: "user-id",
			});
			await harness.setProjectMode("credits");
			await cdb.insert(tables.providerKey).values({
				id: "managed-key-speech-vertex",
				...encryptProviderKeyForStorage(
					"google-test-key",
					"managed-key-speech-vertex",
					null,
				),
				provider: "google-vertex",
				managed: true,
				organizationId: null,
				config: { baseUrl: harness.mockServerUrl },
			});

			const res = await app.request("/v1/audio/speech", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token-speech-vertex",
				},
				body: JSON.stringify({
					model: "google-vertex/gemini-2.5-pro-preview-tts",
					input: "Hello there",
					voice: "Kore",
				}),
			});

			expect(res.status).toBe(200);
			expect(res.headers.get("Content-Type")).toBe("audio/wav");

			const bytes = Buffer.from(await res.arrayBuffer());
			expect(bytes.subarray(0, 4).toString("ascii")).toBe("RIFF");
			expect(bytes.subarray(8, 12).toString("ascii")).toBe("WAVE");
			expect(bytes.length).toBe(44 + 16);

			const logs = await waitForLogs(1);
			const log = logs.find(
				(l) => l.usedModel === "google-vertex/gemini-2.5-pro-preview-tts",
			);
			expect(log).toBeDefined();
			expect(log?.hasError).toBe(false);
			expect(log?.finishReason).toBe("stop");
			expect(log?.usedModelMapping).toBe("gemini-2.5-pro-tts");
			expect(log?.promptTokens).toBe("5");
			expect(log?.completionTokens).toBe("42");
			// 42 audio output tokens * $20/1M.
			expect(Number(log?.outputCost)).toBeCloseTo(42 * 20e-6, 10);
		} finally {
			await harness.setProjectMode("api-keys");
			if (originalGoogleCloudProject !== undefined) {
				process.env.LLM_GOOGLE_CLOUD_PROJECT = originalGoogleCloudProject;
			} else {
				delete process.env.LLM_GOOGLE_CLOUD_PROJECT;
			}
		}
	});

	test("/v1/audio/speech serves gemini-3.1-flash-tts-preview via Vertex", async () => {
		await seedKeys(
			"real-token-speech-vertex-31",
			"token-id-speech-vertex-31",
			"google-vertex",
		);

		const res = await app.request("/v1/audio/speech", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-speech-vertex-31",
			},
			body: JSON.stringify({
				model: "google-vertex/gemini-3.1-flash-tts-preview",
				input: "Hello there",
				response_format: "pcm",
			}),
		});

		expect(res.status).toBe(200);
		expect(res.headers.get("Content-Type")).toBe("audio/pcm");
		const bytes = Buffer.from(await res.arrayBuffer());
		expect(bytes.length).toBe(16);

		const logs = await waitForLogs(1);
		const log = logs.find(
			(l) => l.usedModel === "google-vertex/gemini-3.1-flash-tts-preview",
		);
		expect(log).toBeDefined();
		expect(log?.hasError).toBe(false);
		expect(log?.finishReason).toBe("stop");
	});

	test("/v1/audio/speech passes Gemini 3.8 WAV through without re-wrapping", async () => {
		await seedKeys("real-token-speech-38-wav", "token-id-speech-38-wav");

		const res = await app.request("/v1/audio/speech", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-speech-38-wav",
			},
			body: JSON.stringify({
				model: "google-ai-studio/gemini-3.8-flash-tts",
				input: "Hello there",
				instructions: "Say cheerfully",
			}),
		});

		expect(res.status).toBe(200);
		expect(res.headers.get("Content-Type")).toBe("audio/wav");
		const bytes = Buffer.from(await res.arrayBuffer());
		expect(bytes.subarray(0, 4).toString("ascii")).toBe("RIFF");
		// Single 44-byte header + 16 bytes of mock PCM payload.
		expect(bytes.length).toBe(44 + 16);
		expect(getLastGoogleSpeechPart()).toEqual({
			text: "Hello there",
			speechMetadata: { style: "Say cheerfully" },
		});
	});

	test("/v1/audio/speech strips the Gemini 3.8 WAV header for PCM", async () => {
		await seedKeys("real-token-speech-38-pcm", "token-id-speech-38-pcm");

		const res = await app.request("/v1/audio/speech", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-speech-38-pcm",
			},
			body: JSON.stringify({
				model: "google-ai-studio/gemini-3.8-flash-lite-tts",
				input: "Hello there",
				response_format: "pcm",
			}),
		});

		expect(res.status).toBe(200);
		expect(res.headers.get("Content-Type")).toBe("audio/pcm");
		const bytes = Buffer.from(await res.arrayBuffer());
		expect(bytes.length).toBe(16);
		expect(getLastGoogleSpeechPart()).toEqual({ text: "Hello there" });
	});

	test("/v1/audio/speech prefixes instructions for earlier Gemini TTS", async () => {
		await seedKeys(
			"real-token-speech-instructions",
			"token-id-speech-instructions",
		);

		const res = await app.request("/v1/audio/speech", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-speech-instructions",
			},
			body: JSON.stringify({
				model: "google-ai-studio/gemini-3.1-flash-tts-preview",
				input: "Hello there",
				instructions: "Say cheerfully",
			}),
		});

		expect(res.status).toBe(200);
		expect(getLastGoogleSpeechPart()).toEqual({
			text: "Say cheerfully: Hello there",
		});
	});

	test("/v1/audio/speech proxies OpenAI tts-1 and bills by characters", async () => {
		await seedKeys(
			"real-token-speech-openai",
			"token-id-speech-openai",
			"openai",
		);

		const input = "Hello from OpenAI";
		const res = await app.request("/v1/audio/speech", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-speech-openai",
			},
			body: JSON.stringify({
				model: "tts-1",
				input,
				voice: "alloy",
			}),
		});

		expect(res.status).toBe(200);
		// Default OpenAI format is mp3.
		expect(res.headers.get("Content-Type")).toBe("audio/mpeg");
		const bytes = Buffer.from(await res.arrayBuffer());
		expect(bytes.toString("ascii")).toBe("MOCK_OPENAI_AUDIO");

		const logs = await waitForLogs(1);
		const log = logs.find((l) => l.usedModel === "openai/tts-1");
		expect(log).toBeDefined();
		expect(log?.hasError).toBe(false);
		expect(log?.finishReason).toBe("stop");
		// tts-1 bills $15 / 1M input characters.
		expect(Number(log?.inputCost)).toBeCloseTo(input.length * 15e-6, 12);
	});

	test("/v1/audio/speech proxies ElevenLabs and bills by characters", async () => {
		await seedKeys(
			"real-token-speech-eleven",
			"token-id-speech-eleven",
			"elevenlabs",
		);

		const input = "Hello from ElevenLabs";
		const res = await app.request("/v1/audio/speech", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-speech-eleven",
			},
			body: JSON.stringify({
				model: "eleven-multilingual-v2",
				input,
				voice: "Sarah",
			}),
		});

		expect(res.status).toBe(200);
		// Default ElevenLabs format is mp3.
		expect(res.headers.get("Content-Type")).toBe("audio/mpeg");
		const bytes = Buffer.from(await res.arrayBuffer());
		expect(bytes.toString("ascii")).toBe("MOCK_ELEVENLABS_AUDIO");

		const logs = await waitForLogs(1);
		const log = logs.find(
			(l) => l.usedModel === "elevenlabs/eleven-multilingual-v2",
		);
		expect(log).toBeDefined();
		expect(log?.hasError).toBe(false);
		expect(log?.finishReason).toBe("stop");
		// eleven-multilingual-v2 bills $110 / 1M input characters.
		expect(Number(log?.inputCost)).toBeCloseTo(input.length * 110e-6, 12);
		expect(getLastElevenLabsVoiceId()).toBe("OZ0L6eISlOejga3XjDFt");
	});

	test("/v1/audio/speech forwards a raw ElevenLabs voice library id", async () => {
		await seedKeys(
			"real-token-speech-eleven-raw",
			"token-id-speech-eleven-raw",
			"elevenlabs",
		);

		const res = await app.request("/v1/audio/speech", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-speech-eleven-raw",
			},
			body: JSON.stringify({
				model: "eleven-multilingual-v2",
				input: "Hello from a library voice",
				voice: "21m00Tcm4TlvDq8ikWAM",
			}),
		});

		expect(res.status).toBe(200);
		expect(getLastElevenLabsVoiceId()).toBe("21m00Tcm4TlvDq8ikWAM");
	});

	test("/v1/audio/speech keeps the key healthy after an inaccessible voice", async () => {
		await seedKeys(
			"real-token-speech-eleven-denied",
			"token-id-speech-eleven-denied",
			"elevenlabs",
		);
		const speak = async (voice: string) =>
			await app.request("/v1/audio/speech", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token-speech-eleven-denied",
				},
				body: JSON.stringify({
					model: "eleven-multilingual-v2",
					input: "Hello",
					voice,
				}),
			});

		const denied = await speak("NoAccessVoiceId00000");
		expect(denied.status).toBe(403);
		expect(
			isTrackedKeyHealthy(
				"provider-key-elevenlabs-token-id-speech-eleven-denied",
			),
		).toBe(true);

		const ok = await speak("Sarah");
		expect(ok.status).toBe(200);
	});

	test("/v1/audio/speech rejects an unknown ElevenLabs voice name", async () => {
		await seedKeys(
			"real-token-speech-eleven-bad",
			"token-id-speech-eleven-bad",
			"elevenlabs",
		);

		const res = await app.request("/v1/audio/speech", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-speech-eleven-bad",
			},
			body: JSON.stringify({
				model: "eleven-multilingual-v2",
				input: "Hello",
				voice: "not-a-voice",
			}),
		});

		expect(res.status).toBe(400);
		expect(JSON.stringify(await res.json())).toContain("Unsupported voice");
	});

	test("/v1/audio/speech proxies Groq Orpheus as WAV and bills by characters", async () => {
		await seedKeys("real-token-speech-groq", "token-id-speech-groq", "groq");

		const input = "مرحبا، كيف حالك؟";
		const res = await app.request("/v1/audio/speech", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-speech-groq",
			},
			body: JSON.stringify({
				model: "groq/orpheus-arabic-saudi",
				input,
				voice: "noura",
				speed: 1.5,
			}),
		});

		expect(res.status).toBe(200);
		// Orpheus only emits WAV, so it is the default format.
		expect(res.headers.get("Content-Type")).toBe("audio/wav");
		const bytes = Buffer.from(await res.arrayBuffer());
		expect(bytes.length).toBeGreaterThan(0);

		const logs = await waitForLogs(1);
		const log = logs.find((l) => l.usedModel === "groq/orpheus-arabic-saudi");
		expect(log).toBeDefined();
		expect(log?.hasError).toBe(false);
		// Orpheus Arabic Saudi bills $40 / 1M input characters.
		expect(Number(log?.inputCost)).toBeCloseTo(input.length * 40e-6, 12);
	});

	test("/v1/audio/speech rejects non-WAV formats on Groq Orpheus", async () => {
		await seedKeys(
			"real-token-speech-groq-mp3",
			"token-id-speech-groq-mp3",
			"groq",
		);

		const res = await app.request("/v1/audio/speech", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-speech-groq-mp3",
			},
			body: JSON.stringify({
				model: "groq/orpheus-arabic-saudi",
				input: "مرحبا",
				response_format: "mp3",
			}),
		});

		expect(res.status).toBe(400);
		const json = await res.json();
		expect(json.error.code).toBe("unsupported_response_format");
	});

	test("/v1/audio/speech proxies Together Qwen3 TTS and bills by characters", async () => {
		await seedKeys(
			"real-token-speech-together",
			"token-id-speech-together",
			"together-ai",
		);

		const input = "Hello from Together";
		const res = await app.request("/v1/audio/speech", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-speech-together",
			},
			body: JSON.stringify({
				model: "together-ai/qwen3-tts-1.7b",
				input,
				speed: 1.25,
			}),
		});

		expect(res.status).toBe(200);
		expect(res.headers.get("Content-Type")).toBe("audio/mpeg");
		// The log is written once the streamed audio has been consumed.
		expect((await res.arrayBuffer()).byteLength).toBeGreaterThan(0);

		const logs = await waitForLogs(1);
		const log = logs.find((l) => l.usedModel === "together-ai/qwen3-tts-1.7b");
		expect(log?.hasError).toBe(false);
		expect(log?.upstreamRequest).toMatchObject({
			model: "Qwen/Qwen3-TTS-12Hz-1.7B",
			voice: "vivian",
			response_format: "mp3",
			speed: 1.25,
		});
		expect(log?.upstreamRequest).not.toHaveProperty("stream_format");
		// Qwen3 TTS on Together bills $20 / 1M input characters.
		expect(Number(log?.inputCost)).toBeCloseTo(input.length * 20e-6, 12);
	});

	test.each([
		[{ response_format: "opus" }, "unsupported_response_format"],
		[{ voice: "alloy" }, "unsupported_voice"],
	])(
		"/v1/audio/speech rejects %o on Together Qwen3 TTS",
		async (params, code) => {
			await seedKeys(
				"real-token-speech-together-bad",
				"token-id-speech-together-bad",
				"together-ai",
			);

			const res = await app.request("/v1/audio/speech", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token-speech-together-bad",
				},
				body: JSON.stringify({
					model: "together-ai/qwen3-tts-1.7b",
					input: "Hello",
					...params,
				}),
			});

			expect(res.status).toBe(400);
			expect((await res.json()).error.code).toBe(code);
		},
	);

	function mockJsonSpeech(body: unknown, status = 200) {
		return vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(Response.json(body, { status }));
	}

	function mistralSpeechRequest(params: Record<string, unknown>) {
		return app.request("/v1/audio/speech", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-speech-mistral",
			},
			body: JSON.stringify({
				model: "mistral/voxtral-mini-tts-3-1",
				...params,
			}),
		});
	}

	test("/v1/audio/speech proxies Mistral Voxtral TTS and bills by code points", async () => {
		await seedKeys(
			"real-token-speech-mistral",
			"token-id-speech-mistral",
			"mistral",
		);
		const mp3 = Buffer.from("ID3\u0004\u0000\u0000mistral-audio", "latin1");
		const spy = mockJsonSpeech({ audio_data: mp3.toString("base64") });
		try {
			// The emoji is one code point but two UTF-16 units.
			const input = "Hello from Mistral 😀";
			const res = await mistralSpeechRequest({ input, speed: 1.25 });

			expect(res.status).toBe(200);
			expect(res.headers.get("Content-Type")).toBe("audio/mpeg");
			expect(Buffer.from(await res.arrayBuffer())).toEqual(mp3);

			const [url, init] = spy.mock.calls[0]!;
			expect(String(url)).toBe(`${harness.mockServerUrl}/v1/audio/speech`);
			expect(JSON.parse(String(init?.body))).toEqual({
				model: "voxtral-mini-tts-3-1",
				input,
				voice_id: "en_paul_neutral",
				response_format: "mp3",
			});

			const [log] = await waitForLogs(1);
			expect(log.hasError).toBe(false);
			expect(log.usedModel).toBe("mistral/voxtral-mini-tts-3-1");
			// Voxtral Mini TTS 3.1 bills $13 / 1M input characters.
			expect(Array.from(input).length).toBe(input.length - 1);
			expect(Number(log.inputCost)).toBeCloseTo(
				Array.from(input).length * 13e-6,
				12,
			);
		} finally {
			spy.mockRestore();
		}
	});

	test("/v1/audio/speech converts Mistral float PCM to 16-bit PCM", async () => {
		await seedKeys(
			"real-token-speech-mistral",
			"token-id-speech-mistral",
			"mistral",
		);
		const float = Buffer.alloc(16);
		[0, 0.5, -1, 2].forEach((sample, i) => float.writeFloatLE(sample, i * 4));
		const spy = mockJsonSpeech({ audio_data: float.toString("base64") });
		try {
			const res = await mistralSpeechRequest({
				input: "Hi",
				voice: "gb_jane_neutral",
				response_format: "pcm",
				stream_format: "sse",
			});

			expect(res.status).toBe(200);
			expect(res.headers.get("Content-Type")).toBe("text/event-stream");
			const events = (await res.text())
				.split("\n\n")
				.filter((frame) => frame.startsWith("data: "))
				.map(
					(frame) =>
						JSON.parse(frame.slice(6)) as {
							type: string;
							audio?: string;
							usage?: { input_characters?: number; cost?: number };
						},
				);
			const pcm = Buffer.from(events[0]!.audio!, "base64");
			expect([0, 1, 2, 3].map((i) => pcm.readInt16LE(i * 2))).toEqual([
				0, 16384, -32768, 32767,
			]);
			expect(events.at(-1)).toMatchObject({
				type: "speech.audio.done",
				usage: { input_characters: 2 },
			});
			expect(events.at(-1)?.usage?.cost).toBeCloseTo(2 * 13e-6, 12);
			expect(JSON.parse(String(spy.mock.calls[0]![1]?.body))).toMatchObject({
				voice_id: "gb_jane_neutral",
				response_format: "pcm",
			});
		} finally {
			spy.mockRestore();
		}
	});

	const wavHeaderOnly = Buffer.alloc(44);
	wavHeaderOnly.write("RIFF", 0, "latin1");
	wavHeaderOnly.write("WAVEfmt ", 8, "latin1");
	wavHeaderOnly.write("data", 36, "latin1");

	test.each([
		{ name: "empty audio", body: { audio_data: "" }, format: undefined },
		{ name: "non-string audio", body: { audio_data: true }, format: undefined },
		{
			name: "a WAV header without samples",
			body: { audio_data: wavHeaderOnly.toString("base64") },
			format: "wav",
		},
	])(
		"/v1/audio/speech fails a Mistral response with $name",
		async ({ body, format }) => {
			await seedKeys(
				"real-token-speech-mistral",
				"token-id-speech-mistral",
				"mistral",
			);
			const spy = mockJsonSpeech(body);
			try {
				const res = await mistralSpeechRequest({
					input: "Hello",
					...(format ? { response_format: format } : {}),
				});

				expect(res.status).toBe(502);
				expect((await res.json()).error.code).toBe("no_audio");
				const [log] = await waitForLogs(1);
				expect(log.hasError).toBe(true);
				expect(Number(log.cost)).toBe(0);
			} finally {
				spy.mockRestore();
			}
		},
	);

	test("/v1/audio/speech surfaces Mistral's top-level error message", async () => {
		await seedKeys(
			"real-token-speech-mistral",
			"token-id-speech-mistral",
			"mistral",
		);
		const spy = mockJsonSpeech(
			{
				object: "error",
				message: "Either ref_audio or voice must be provided.",
				type: "invalid_request_error",
			},
			400,
		);
		try {
			const res = await mistralSpeechRequest({ input: "Hello" });

			expect(res.status).toBe(400);
			expect((await res.json()).error.message).toBe(
				"Either ref_audio or voice must be provided.",
			);
		} finally {
			spy.mockRestore();
		}
	});

	test.each([
		[{ response_format: "aac" }, "unsupported_response_format"],
		[{ voice: "alloy" }, "unsupported_voice"],
	])(
		"/v1/audio/speech rejects %o on Mistral Voxtral TTS",
		async (params, code) => {
			await seedKeys(
				"real-token-speech-mistral",
				"token-id-speech-mistral",
				"mistral",
			);

			const res = await mistralSpeechRequest({ input: "Hello", ...params });

			expect(res.status).toBe(400);
			expect((await res.json()).error.code).toBe(code);
		},
	);

	function deepInfraSpeechRequest(params: Record<string, unknown>) {
		return app.request("/v1/audio/speech", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-speech-deepinfra",
			},
			body: JSON.stringify({ input: "Hello", ...params }),
		});
	}

	test.each([
		{
			model: "deepinfra/qwen3-tts-1.7b",
			externalId: "Qwen/Qwen3-TTS",
			voice: "Vivian",
			price: 20e-6,
		},
		{
			model: "deepinfra/chatterbox-turbo",
			externalId: "ResembleAI/chatterbox-turbo",
			voice: "default",
			price: 1e-6,
		},
	])(
		"/v1/audio/speech proxies $model and bills by characters",
		async ({ model, externalId, voice, price }) => {
			await seedKeys(
				"real-token-speech-deepinfra",
				"token-id-speech-deepinfra",
				"deepinfra",
			);
			const mp3 = Buffer.from("ID3\u0004\u0000\u0000deepinfra-audio", "latin1");
			const spy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
				new Response(mp3, {
					headers: { "Content-Type": "application/octet-stream" },
				}),
			);
			try {
				const input = "Hello from DeepInfra";
				const res = await deepInfraSpeechRequest({
					model,
					input,
					speed: 2,
					voice: voice.toLowerCase(),
				});

				expect(res.status).toBe(200);
				expect(res.headers.get("Content-Type")).toBe("audio/mpeg");
				expect(Buffer.from(await res.arrayBuffer())).toEqual(mp3);

				const [url, init] = spy.mock.calls[0]!;
				expect(String(url)).toBe(`${harness.mockServerUrl}/audio/speech`);
				expect(JSON.parse(String(init?.body))).toEqual({
					model: externalId,
					input,
					voice,
					response_format: "mp3",
				});

				const [log] = await waitForLogs(1);
				expect(log.hasError).toBe(false);
				expect(log.usedModel).toBe(model);
				expect(Number(log.inputCost)).toBeCloseTo(input.length * price, 12);
			} finally {
				spy.mockRestore();
			}
		},
	);

	test.each([
		{ params: {}, languageId: "en" },
		{ params: { language: "fr" }, languageId: "fr" },
	])(
		"/v1/audio/speech sends Chatterbox Multilingual language $languageId",
		async ({ params, languageId }) => {
			await seedKeys(
				"real-token-speech-deepinfra",
				"token-id-speech-deepinfra",
				"deepinfra",
			);
			const pcm = Buffer.from([1, 0, 2, 0]);
			const spy = mockJsonSpeech({
				audio: `data:audio/pcm;rate=24000;base64,${pcm.toString("base64")}`,
				input_character_length: 9,
			});
			try {
				// The emoji is one code point but two UTF-16 units.
				const input = "Bonjour 😀";
				const res = await deepInfraSpeechRequest({
					model: "chatterbox-multilingual",
					input,
					response_format: "pcm",
					...params,
				});

				expect(res.status).toBe(200);
				expect(Buffer.from(await res.arrayBuffer())).toEqual(pcm);

				const [url, init] = spy.mock.calls[0]!;
				expect(String(url)).toBe(
					`${harness.mockServerUrl}/v1/inference/ResembleAI/chatterbox-multilingual`,
				);
				expect(JSON.parse(String(init?.body))).toEqual({
					text: input,
					language_id: languageId,
					response_format: "pcm",
				});

				const [log] = await waitForLogs(1);
				expect(log.hasError).toBe(false);
				expect(Number(log.inputCost)).toBeCloseTo(9 * 1e-6, 12);
			} finally {
				spy.mockRestore();
			}
		},
	);

	test.each([409, 429])(
		"/v1/audio/speech answers 502 when the provider returns %i",
		async (status) => {
			await seedKeys(
				"real-token-speech-deepinfra",
				"token-id-speech-deepinfra",
				"deepinfra",
			);
			const spy = vi
				.spyOn(globalThis, "fetch")
				.mockImplementation(async () =>
					Response.json({ detail: "Model busy" }, { status }),
				);
			try {
				const res = await deepInfraSpeechRequest({
					model: "chatterbox-multilingual",
				});

				expect(res.status).toBe(502);
				expect((await res.json()).error).toMatchObject({
					message: expect.stringContaining("Model busy"),
					type: "upstream_error",
					code: "provider_key_error",
				});
			} finally {
				spy.mockRestore();
			}
		},
	);

	test("/v1/audio/speech keeps a blocked safety identifier a client error", async () => {
		await seedKeys(
			"real-token-speech-deepinfra",
			"token-id-speech-deepinfra",
			"deepinfra",
		);
		const spy = mockJsonSpeech(
			{ error: { message: "Blocked", code: "safety_identifier_blocked" } },
			429,
		);
		try {
			const res = await deepInfraSpeechRequest({
				model: "chatterbox-multilingual",
			});

			expect(res.status).toBe(429);
			expect((await res.json()).error.type).toBe("invalid_request_error");
		} finally {
			spy.mockRestore();
		}
	});

	test.each([
		{ detail: "Voice ID 'x' not found", message: "Voice ID 'x' not found" },
		{
			detail: [{ msg: "String should have at most 5000 characters" }],
			message: "String should have at most 5000 characters",
		},
	])(
		"/v1/audio/speech surfaces DeepInfra's error detail: $message",
		async ({ detail, message }) => {
			await seedKeys(
				"real-token-speech-deepinfra",
				"token-id-speech-deepinfra",
				"deepinfra",
			);
			const spy = mockJsonSpeech({ detail }, 422);
			try {
				const res = await deepInfraSpeechRequest({
					model: "chatterbox-multilingual",
				});

				expect((await res.json()).error.message).toBe(message);
			} finally {
				spy.mockRestore();
			}
		},
	);

	test.each([
		[
			{ model: "chatterbox-multilingual", language: "xx" },
			"unsupported_language",
		],
		[
			{ model: "chatterbox-turbo", response_format: "aac" },
			"unsupported_response_format",
		],
		[
			{ model: "deepinfra/qwen3-tts-1.7b", voice: "alloy" },
			"unsupported_voice",
		],
	])("/v1/audio/speech rejects %o on DeepInfra", async (params, code) => {
		await seedKeys(
			"real-token-speech-deepinfra",
			"token-id-speech-deepinfra",
			"deepinfra",
		);

		const res = await deepInfraSpeechRequest(params);

		expect(res.status).toBe(400);
		expect((await res.json()).error.code).toBe(code);
	});

	test("/v1/audio/speech proxies Qwen TTS via DashScope and bills by characters", async () => {
		await seedKeys("real-token-speech-qwen", "token-id-speech-qwen", "alibaba");

		const input = "Hello from Qwen TTS";
		const res = await app.request("/v1/audio/speech", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-speech-qwen",
			},
			body: JSON.stringify({
				model: "qwen-audio-3.0-tts-plus",
				input,
				voice: "longanlingxin",
			}),
		});

		expect(res.status).toBe(200);
		// DashScope emits a WAV file URL which the gateway downloads and returns.
		expect(res.headers.get("Content-Type")).toBe("audio/wav");
		const bytes = Buffer.from(await res.arrayBuffer());
		expect(bytes.toString("ascii")).toBe("MOCK_DASHSCOPE_AUDIO");

		const logs = await waitForLogs(1);
		const log = logs.find(
			(l) => l.usedModel === "alibaba/qwen-audio-3.0-tts-plus",
		);
		expect(log).toBeDefined();
		expect(log?.hasError).toBe(false);
		expect(log?.finishReason).toBe("stop");
		// qwen-audio-3.0-tts-plus bills $20.00 / 1M input characters.
		expect(Number(log?.inputCost)).toBeCloseTo(input.length * 20e-6, 12);
		// The org retains payloads, so the audio summary survives insertLog.
		expect(log?.content).toBeTruthy();
	});

	test("Qwen TTS bills DashScope's reported character count", async () => {
		await seedKeys(
			"real-token-speech-qwen-cjk",
			"token-id-speech-qwen-cjk",
			"alibaba",
		);

		const res = await app.request("/v1/audio/speech", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-speech-qwen-cjk",
			},
			body: JSON.stringify({
				model: "qwen-audio-3.1-tts-plus",
				input: "你好 TTS",
			}),
		});

		expect(res.status).toBe(200);
		const logs = await waitForLogs(1);
		const log = logs.find(
			(l) => l.usedModel === "alibaba/qwen-audio-3.1-tts-plus",
		);
		// Two CJK characters count double: 2 × 2 + 4 = 8 billable characters
		// at $30.00 / 1M.
		expect(Number(log?.inputCost)).toBeCloseTo(8 * 30e-6, 12);
		// DashScope also reports tokens, but character-priced models ignore them.
		expect(Number(log?.outputCost)).toBe(0);
		expect(log?.promptTokens).toBeNull();
		expect(Number(log?.cost)).toBeCloseTo(8 * 30e-6, 12);
	});

	test("token-priced Qwen TTS bills DashScope's reported tokens", async () => {
		await seedKeys(
			"real-token-speech-qwen-flash",
			"token-id-speech-qwen-flash",
			"alibaba",
		);

		const res = await app.request("/v1/audio/speech", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-speech-qwen-flash",
			},
			body: JSON.stringify({
				model: "alibaba/qwen-audio-3.1-tts-flash",
				input: "Hello from Qwen TTS Flash",
				stream_format: "sse",
			}),
		});

		expect(res.status).toBe(200);
		expect(getLastDashScopeSpeechInput()).toMatchObject({
			text: "Hello from Qwen TTS Flash",
			voice: "longanlingxin_v3.1",
		});
		const done = (await res.text())
			.split("\n\n")
			.map((frame) => frame.replace(/^data: /, ""))
			.filter((data) => data.startsWith("{"))
			.map((data) => JSON.parse(data))
			.find((event) => event.type === "speech.audio.done");
		// The mock reports 12 input and 345 output tokens; Flash bills
		// $0.23 / 1M input and $1.87 / 1M output tokens.
		const inputCost = 12 * 0.23e-6;
		const outputCost = 345 * 1.87e-6;
		const expectedCost = inputCost + outputCost;
		expect(done.usage).toMatchObject({
			input_tokens: 12,
			output_tokens: 345,
			total_tokens: 357,
		});
		expect(done.usage.cost).toBeCloseTo(expectedCost, 12);

		const [log] = await waitForLogs(1);
		expect(log).toMatchObject({
			usedModel: "alibaba/qwen-audio-3.1-tts-flash",
			hasError: false,
			promptTokens: "12",
			completionTokens: "345",
			totalTokens: "357",
			estimatedCost: false,
		});
		expect(Number(log.inputCost)).toBeCloseTo(12 * 0.23e-6, 12);
		expect(Number(log.outputCost)).toBeCloseTo(345 * 1.87e-6, 12);
		expect(Number(log.cost)).toBeCloseTo(expectedCost, 12);
	});

	test("token-priced Qwen TTS without token usage is an estimated cost", async () => {
		await seedKeys(
			"real-token-speech-qwen-nousage",
			"token-id-speech-qwen-nousage",
			"alibaba",
		);

		const res = await app.request("/v1/audio/speech", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-speech-qwen-nousage",
			},
			body: JSON.stringify({
				model: "qwen-audio-3.1-tts-flash",
				input: "TRIGGER_NO_TOKEN_USAGE",
			}),
		});

		expect(res.status).toBe(200);
		const [log] = await waitForLogs(1);
		expect(log).toMatchObject({
			hasError: false,
			promptTokens: null,
			completionTokens: null,
			estimatedCost: true,
		});
	});

	test.each([
		{
			name: "sends the input as the whole prompt",
			instructions: undefined,
			textPrompt: "Hello from Qwen TTS Next",
		},
		{
			name: "describes the voice from instructions",
			instructions: "a calm, warm female narrator",
			textPrompt:
				'Speaker: a calm, warm female narrator. Lines: "Hello from Qwen TTS Next"',
		},
	])(
		"Qwen TTS Next $name in text_prompt",
		async ({ instructions, textPrompt }) => {
			await seedKeys(
				"real-token-speech-qwen-next",
				"token-id-speech-qwen-next",
				"alibaba",
			);

			const res = await app.request("/v1/audio/speech", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token-speech-qwen-next",
				},
				body: JSON.stringify({
					model: "qwen-audio-3.1-tts-next",
					input: "Hello from Qwen TTS Next",
					instructions,
				}),
			});

			expect(res.status).toBe(200);
			expect(res.headers.get("Content-Type")).toBe("audio/wav");
			// DashScope audio generation rejects `voice` and `text`.
			expect(getLastDashScopeSpeechInput()).toStrictEqual({
				text_prompt: textPrompt,
				format: "wav",
				sample_rate: 24000,
				channels: 1,
			});
			const [log] = await waitForLogs(1);
			// $0.93 / 1M input and $1.87 / 1M output tokens.
			const inputCost = 12 * 0.93e-6;
			const outputCost = 345 * 1.87e-6;
			expect(Number(log.cost)).toBeCloseTo(inputCost + outputCost, 12);
		},
	);

	test("sends instructions to Qwen-Audio-4-TTS as its style", async () => {
		await seedKeys(
			"test-token-speech-qwen4",
			"token-id-speech-qwen4",
			"alibaba",
		);
		const speak = async (body: Record<string, string>) =>
			await app.request("/v1/audio/speech", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer test-token-speech-qwen4",
				},
				body: JSON.stringify({ input: "Hello", ...body }),
			});

		const res = await speak({
			model: "qwen-audio-4-tts",
			instructions: "calm and slow",
		});
		expect(res.status).toBe(200);
		expect(getLastDashScopeSpeechInput()).toStrictEqual({
			text: "Hello",
			voice: "longanlingxin_v4",
			format: "wav",
			sample_rate: 24000,
			instruction: "calm and slow",
		});

		await speak({ model: "qwen-audio-3.1-tts-plus", instructions: "calm" });
		expect(getLastDashScopeSpeechInput()).not.toHaveProperty("instruction");
	});

	test("Qwen TTS Next rejects a preset voice", async () => {
		await seedKeys(
			"real-token-speech-qwen-next-voice",
			"token-id-speech-qwen-next-voice",
			"alibaba",
		);

		const res = await app.request("/v1/audio/speech", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-speech-qwen-next-voice",
			},
			body: JSON.stringify({
				model: "qwen-audio-3.1-tts-next",
				input: "Hello",
				voice: "longanlingxin_v3.1",
			}),
		});

		expect(res.status).toBe(400);
		expect((await res.json()).error).toMatchObject({
			param: "voice",
			code: "unsupported_voice",
		});

		// Clients without a voice picker may send an empty voice.
		const empty = await app.request("/v1/audio/speech", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-speech-qwen-next-voice",
			},
			body: JSON.stringify({
				model: "qwen-audio-3.1-tts-next",
				input: "Hello",
				voice: "",
			}),
		});
		expect(empty.status).toBe(200);
		expect(getLastDashScopeSpeechInput()).not.toHaveProperty("voice");
	});

	test("preserves a speech HTTP 400 when the error body breaks", async () => {
		await seedKeys("real-token-speech-wav", "token-id-speech-wav");
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
			new Response(
				new ReadableStream({
					pull(controller) {
						controller.error(new TypeError("terminated"));
					},
				}),
				{ status: 400 },
			),
		);
		try {
			const res = await app.request("/v1/audio/speech", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token-speech-wav",
				},
				body: JSON.stringify({
					model: "gemini-2.5-flash-preview-tts",
					voice: "Kore",
					input: "Hello",
				}),
			});
			expect(res.status).toBe(400);
			const [entry] = await waitForLogs(1);
			expect(entry).toMatchObject({
				unifiedFinishReason: "client_error",
				errorDetails: { statusCode: 400 },
				retried: false,
			});
		} finally {
			fetchSpy.mockRestore();
		}
	});

	test("a DashScope JSON audio download is an unbilled upstream failure", async () => {
		await seedKeys(
			"test-token-speech-download",
			"speech-download-key",
			"alibaba",
		);
		const originalFetch = globalThis.fetch;
		const spy = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation((input, init) =>
				String(input) === `${harness.mockServerUrl}/mock-dashscope-audio.wav`
					? Promise.resolve(Response.json({ error: { message: "No audio" } }))
					: originalFetch(input, init),
			);
		try {
			const res = await app.request("/v1/audio/speech", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer test-token-speech-download",
				},
				body: JSON.stringify({
					model: "qwen-audio-3.0-tts-flash",
					input: "Hello",
				}),
			});
			expect(res.status).toBe(502);
			const [entry] = await waitForLogs(1);
			expect(entry).toMatchObject({
				hasError: true,
				unifiedFinishReason: "upstream_error",
			});
			expect(Number(entry.cost)).toBe(0);
		} finally {
			spy.mockRestore();
		}
	});

	test("a disconnect during a speech download is a cancellation", async () => {
		await seedKeys(
			"test-token-speech-download",
			"speech-download-key",
			"alibaba",
		);
		const client = new AbortController();
		const originalFetch = globalThis.fetch;
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation((input, init) => {
				if (
					String(input) === `${harness.mockServerUrl}/mock-dashscope-audio.wav`
				) {
					client.abort();
					return Promise.reject(new TypeError("terminated"));
				}
				return originalFetch(input, init);
			});
		try {
			const res = await app.request("/v1/audio/speech", {
				method: "POST",
				signal: client.signal,
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer test-token-speech-download",
				},
				body: JSON.stringify({
					model: "qwen-audio-3.0-tts-flash",
					input: "Hello",
				}),
			});
			expect(res.status).toBe(400);
			const [entry] = await waitForLogs(1);
			expect(entry).toMatchObject({
				canceled: true,
				hasError: false,
				unifiedFinishReason: "canceled",
				errorDetails: null,
			});
		} finally {
			fetchSpy.mockRestore();
		}
	});

	test.each([403, 500, 200])(
		"records failed speech downloads as upstream errors (download status %s)",
		async (downloadStatus) => {
			await seedKeys(
				"test-token-speech-download",
				"speech-download-key",
				"alibaba",
			);
			const originalFetch = globalThis.fetch;
			const fetchSpy = vi
				.spyOn(globalThis, "fetch")
				.mockImplementation((input, init) => {
					if (
						String(input) ===
						`${harness.mockServerUrl}/mock-dashscope-audio.wav`
					) {
						return Promise.resolve(
							new Response(null, { status: downloadStatus }),
						);
					}
					return originalFetch(input, init);
				});
			try {
				const res = await app.request("/v1/audio/speech", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: "Bearer test-token-speech-download",
					},
					body: JSON.stringify({
						model: "qwen-audio-3.0-tts-flash",
						input: "Hello",
					}),
				});
				expect(res.status).toBe(502);
				expect(await res.json()).toMatchObject({
					error: { type: "upstream_error", code: "no_audio" },
				});
				const [log] = await waitForLogs(1);
				const expectedStatus = downloadStatus === 200 ? 502 : downloadStatus;
				expect(log).toMatchObject({
					hasError: true,
					unifiedFinishReason: "upstream_error",
					usedMode: "api-keys",
					errorDetails: { statusCode: expectedStatus },
					routingMetadata: {
						routing: [
							expect.objectContaining({
								status_code: expectedStatus,
								error_type: "upstream_error",
								succeeded: false,
							}),
						],
					},
				});
			} finally {
				fetchSpy.mockRestore();
			}
		},
	);

	test("/v1/audio/speech rejects unsupported Qwen TTS response_format", async () => {
		await seedKeys(
			"real-token-speech-qwen-mp3",
			"token-id-speech-qwen-mp3",
			"alibaba",
		);

		const res = await app.request("/v1/audio/speech", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-speech-qwen-mp3",
			},
			body: JSON.stringify({
				model: "qwen-audio-3.0-tts-flash",
				input: "Hello there",
				response_format: "mp3",
			}),
		});

		expect(res.status).toBe(400);
		const json = await res.json();
		expect(JSON.stringify(json)).toContain("Unsupported response_format");
	});

	test("/v1/audio/speech rejects unsupported Qwen TTS voice", async () => {
		await seedKeys(
			"real-token-speech-qwen-voice",
			"token-id-speech-qwen-voice",
			"alibaba",
		);

		const res = await app.request("/v1/audio/speech", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-speech-qwen-voice",
			},
			body: JSON.stringify({
				model: "qwen-audio-3.0-tts-plus",
				input: "Hello there",
				voice: "NotARealVoice",
			}),
		});

		expect(res.status).toBe(400);
		const json = await res.json();
		expect(JSON.stringify(json)).toContain("Unsupported voice");
	});

	test("/v1/audio/speech returns a WAV file from ElevenLabs", async () => {
		await seedKeys(
			"real-token-speech-eleven-wav",
			"token-id-speech-eleven-wav",
			"elevenlabs",
		);

		const res = await app.request("/v1/audio/speech", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-speech-eleven-wav",
			},
			body: JSON.stringify({
				model: "eleven-flash-v2-5",
				input: "Hello there",
				response_format: "wav",
			}),
		});

		expect(res.status).toBe(200);
		expect(res.headers.get("Content-Type")).toBe("audio/wav");
		const bytes = Buffer.from(await res.arrayBuffer());
		expect(bytes.toString("ascii")).toBe("MOCK_ELEVENLABS_AUDIO");
	});

	test("/v1/audio/speech rejects unsupported ElevenLabs response_format", async () => {
		await seedKeys(
			"real-token-speech-eleven-aac",
			"token-id-speech-eleven-aac",
			"elevenlabs",
		);

		const res = await app.request("/v1/audio/speech", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-speech-eleven-aac",
			},
			body: JSON.stringify({
				model: "eleven-multilingual-v2",
				input: "Hello there",
				response_format: "aac",
			}),
		});

		expect(res.status).toBe(400);
		const json = await res.json();
		expect(JSON.stringify(json)).toContain("Unsupported response_format");
	});

	test("/v1/audio/speech bills gpt-4o-mini-tts on SSE token usage", async () => {
		await seedKeys(
			"real-token-speech-openai-wav",
			"token-id-speech-openai-wav",
			"openai",
		);

		const res = await app.request("/v1/audio/speech", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-speech-openai-wav",
			},
			body: JSON.stringify({
				model: "gpt-4o-mini-tts",
				input: "Hello there",
				response_format: "wav",
				instructions: "Say it warmly",
			}),
		});

		expect(res.status).toBe(200);
		expect(res.headers.get("Content-Type")).toBe("audio/wav");
		// The SSE audio deltas are reassembled into the full payload.
		const bytes = Buffer.from(await res.arrayBuffer());
		expect(bytes.toString("ascii")).toBe("MOCK_OPENAI_AUDIO");

		const logs = await waitForLogs(1);
		const log = logs.find((l) => l.usedModel === "openai/gpt-4o-mini-tts");
		expect(log).toBeDefined();
		expect(log?.hasError).toBe(false);
		// Usage comes from the speech.audio.done event (input 7, output 42).
		expect(log?.promptTokens).toBe("7");
		expect(log?.completionTokens).toBe("42");
		// $0.60/1M input text tokens + $12/1M output audio tokens.
		expect(Number(log?.inputCost)).toBeCloseTo(7 * 0.6e-6, 12);
		expect(Number(log?.outputCost)).toBeCloseTo(42 * 12e-6, 12);
	});

	test("/v1/audio/speech serves gpt-4o-mini-tts on Azure's v1 API", async () => {
		await seedKeys("real-token-speech-azure", "token-id-speech-azure", "azure");

		const res = await app.request("/v1/audio/speech", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer real-token-speech-azure",
			},
			body: JSON.stringify({
				model: "azure/gpt-4o-mini-tts",
				input: "Hello there",
				response_format: "wav",
			}),
		});

		expect(res.status).toBe(200);
		expect(res.headers.get("Content-Type")).toBe("audio/wav");
		const bytes = Buffer.from(await res.arrayBuffer());
		expect(bytes.toString("ascii")).toBe("MOCK_OPENAI_AUDIO");

		const logs = await waitForLogs(1);
		const log = logs.find((l) => l.usedModel === "azure/gpt-4o-mini-tts");
		expect(log?.hasError).toBe(false);
		expect(log?.promptTokens).toBe("7");
		expect(log?.completionTokens).toBe("42");
		expect(Number(log?.outputCost)).toBeCloseTo(42 * 12e-6, 12);
	});

	test("/v1/audio/speech redacts SSE errors when retention is disabled", async () => {
		await db
			.update(tables.organization)
			.set({ retentionLevel: "none" })
			.where(eq(tables.organization.id, "org-id"));
		await seedKeys(
			"real-token-speech-sse-error",
			"token-id-speech-sse-error",
			"openai",
		);

		const secretError = "Provider echoed secret speech input";
		const originalFetch = globalThis.fetch;
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async (input, init) => {
				const url =
					typeof input === "string"
						? input
						: input instanceof URL
							? input.toString()
							: input.url;
				if (
					url.startsWith(harness.mockServerUrl) &&
					url.endsWith("/v1/audio/speech")
				) {
					return new Response(
						`data: ${JSON.stringify({
							type: "error",
							error: { message: secretError },
						})}\n\n`,
						{
							status: 200,
							headers: { "Content-Type": "text/event-stream" },
						},
					);
				}
				return await originalFetch(input, init);
			});
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});

		try {
			const res = await app.request("/v1/audio/speech", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer real-token-speech-sse-error",
				},
				body: JSON.stringify({
					model: "gpt-4o-mini-tts",
					input: "secret speech input",
				}),
			});

			expect(res.status).toBe(502);
			const warning = warnSpy.mock.calls.find(
				([message]) => message === "Speech API - no audio in SSE stream",
			);
			expect(warning).toBeDefined();
			expect(warning?.[1]).not.toHaveProperty("sseError");
			expect(JSON.stringify(warning)).not.toContain(secretError);
		} finally {
			warnSpy.mockRestore();
			fetchSpy.mockRestore();
		}
	});
});
